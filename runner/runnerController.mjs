// Orchestration boundary. Only trusted host code may supply an executor.
// Never claim from a server-provided command or auto-complete based on exit 0.
import { provisionWorkspace, inspectWorkspace } from './workspaceManager.mjs';
import { attemptIdentity, workspacePaths, privateDir } from './workspaceJournal.mjs';
import { readProcessRecord, unresolvedProcess } from './processJournal.mjs';
import { acquireLock } from '../lib/lock.mjs';
import { writeJson } from '../lib/jsonFile.mjs';
import { randomUUID } from 'node:crypto';
import { captureWorkspaceArtifact } from './workspaceArtifacts.mjs';
import fs from 'node:fs';
import path from 'node:path';

export async function checkpointWorkspace(identity, env=process.env) {
    const id=attemptIdentity(identity);
    const state=inspectWorkspace(id,env);
    if(state.state!=='ready'||!state.exists)throw new Error('Cannot checkpoint an unverified workspace.');
    const paths=workspacePaths(id,env);
    const dir=path.join(paths.dir,'checkpoints');
    privateDir(dir,true);
    const checkpoint={version:1,...id,head:state.head,dirty:state.dirty,unpushed:state.unpushed,
        createdAt:new Date().toISOString(),checkpointId:randomUUID()};
    // Unique append-only metadata; not a backup of the actual working files.
    writeJson(path.join(dir,checkpoint.checkpointId+'.json'),checkpoint,{mode:0o600,durable:true});
    return checkpoint;
}

export async function runWorkerOnce({session,projectId,env=process.env,executor,signal,fetchCommit,claimOptions}={}) {
    if(typeof executor!=='function'||typeof session?.claim!=='function'||session.projectId!==projectId)
        throw new Error('A trusted executor and project-scoped runner session are required.');
    if(signal?.aborted)return {status:'cancelled'};
    const claim=await session.claim(claimOptions);
    if(!claim.claimed)return {status:'idle',reason:claim.reason};
    const id=attemptIdentity(claim.identity);
    const authorizeAttempt=identity=>session.authorizeAttempt(identity);
    const options={env,authorizeAttempt,fetchCommit};
    const workspace=await provisionWorkspace(id,options);
    const paths=workspacePaths(id,env);
    const release=await acquireLock(path.join(paths.dir,'controller'),{staleMs:Infinity,waitMs:1000});
    if(!release.acquired)throw new Error('Workspace controller busy.');
    try{
        if(unresolvedProcess(readProcessRecord(id,env)))throw new Error('Previous process termination requires review.');
        await authorizeAttempt(id);
        const captureArtifact = artifact => captureWorkspaceArtifact({
            inputArtifactIds:claim.dependencySnapshot?.inputs.map(input=>input.artifactId)??[],...artifact,identity:id,session,env });
        let completed=false;
        const completeTask=async result=>{const receipt=await session.complete(result);completed=true;return receipt;};
        const result=signal?.aborted?{status:'cancelled'}:await executor({
            identity:id,workspace,task:claim.task,inputs:claim.inputs??[],signal,options,captureArtifact,completeTask,
        });
        // A provider may be unable to stop. Do not relinquish its authority
        // automatically and never assume an exit code proves task correctness.
        const checkpoint=await checkpointWorkspace(id,env);
        if(unresolvedProcess(readProcessRecord(id,env))||result?.status==='termination-unconfirmed')
            return {status:'review-required',checkpoint};
        if(completed)return {status:'completed',checkpoint};
        const note='Runner stopped; local work retained. Review checkpoint '+checkpoint.checkpointId+' before resuming.';
        try{await authorizeAttempt(id);await session.pause({note});}
        catch{return {status:'checkpoint-retained',checkpoint};}
        return {status:'paused-for-review',checkpoint,processStatus:typeof result?.status==='string'?result.status:'unknown'};
    }finally{release();}
}
