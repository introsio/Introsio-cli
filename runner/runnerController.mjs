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

const candidateQueued = ({ state, integration }) => state === 'verified' && Boolean(integration?.candidateId) &&
    ['building', 'checking', 'advancing', 'integrated'].includes(integration.state);

export function keepAttemptAlive(session, { identity, leaseExpiresAt }, signal) {
    if (typeof session.renewAttempt !== 'function' || !leaseExpiresAt) return { signal, stop() {} };
    const authority = new AbortController();
    let expiry = Date.parse(leaseExpiresAt);
    let renewal, deadline, stopped = false, lostReason;
    const lose = reason => {
        if (stopped || authority.signal.aborted) return;
        lostReason = reason;
        authority.abort(reason);
    };
    const cancel = () => authority.abort(signal.reason);
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const setDeadline = () => {
        clearTimeout(deadline);
        const remaining = expiry - Date.now();
        if (!(remaining > 0)) lose('STALE_LEASE');
        else deadline = setTimeout(() => lose('STALE_LEASE'), remaining);
    };
    const schedule = (delay = Math.min(300000, (expiry - Date.now()) / 3)) => {
        if (!stopped && !authority.signal.aborted) renewal = setTimeout(renew, Math.max(1, delay));
    };
    async function renew() {
        if (stopped || authority.signal.aborted) return;
        try {
            const packet = await session.renewAttempt(identity, { signal: authority.signal });
            if (stopped || authority.signal.aborted) return;
            expiry = Date.parse(packet?.expiresAt);
            setDeadline();
            schedule();
        } catch (error) {
            if (['RUNNER_HTTP_ERROR', 'RUNNER_TRANSPORT_ERROR'].includes(error.code)) schedule(1000);
            else lose(error.code ?? 'AUTHORITY_UNAVAILABLE');
        }
    }
    setDeadline();
    schedule();
    return {
        signal: authority.signal,
        get lost() { return lostReason; },
        stop() { stopped = true; signal?.removeEventListener('abort', cancel); clearTimeout(deadline); clearTimeout(renewal); },
    };
}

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
    const lease = keepAttemptAlive(session, { ...claim, identity: id }, signal);
    try { return await executeHeldAttempt({ session, claim, id, env, executor, lease, fetchCommit }); }
    finally { lease.stop(); }
}

async function executeHeldAttempt({ session, claim, id, env, executor, lease, fetchCommit }) {
    const authorizeAttempt=identity=>session.authorizeAttempt(identity);
    const options={env,authorizeAttempt,fetchCommit};
    const workspace=await provisionWorkspace(id,options);
    const paths=workspacePaths(id,env);
    const release=await acquireLock(path.join(paths.dir,'controller'),{staleMs:Infinity,waitMs:1000});
    if(!release.acquired)throw new Error('Workspace controller busy.');
    try{
        if(unresolvedProcess(readProcessRecord(id,env)))throw new Error('Previous process termination requires review.');
        await authorizeAttempt(id);
        let submittedHead;
        const captureArtifact = async artifact => {
            if (lease.signal?.aborted) throw new Error('Workspace authority is unavailable.');
            const checkpoint = await captureWorkspaceArtifact({
                inputArtifactIds: claim.dependencySnapshot?.inputs.map(input => input.artifactId) ?? [],
                ...artifact, identity: id, session, env,
            });
            if (artifact.publish) submittedHead = candidateQueued(checkpoint) ? checkpoint.headSha : undefined;
            return checkpoint;
        };
        const submitArtifact = async artifact => {
            if (!claim.dependencySnapshot) throw new Error('This task is outside a managed integration run.');
            const checkpoint = await captureArtifact({ ...artifact, publish: true });
            if (checkpoint.state !== 'verified') throw new Error('The managed checkpoint is not verified.');
            if (!submittedHead || !candidateQueued(checkpoint)) {
                throw new Error('The integration candidate requires review.');
            }
            return { artifactId: checkpoint.artifactId, ...checkpoint.integration };
        };
        let completed=false;
        const completeTask = async result => {
            if (lease.signal?.aborted) throw new Error('Workspace authority is unavailable.');
            if (claim.dependencySnapshot) {
                const current = inspectWorkspace(id, env);
                if (!submittedHead || current.state !== 'ready' || current.head !== submittedHead || current.dirty) {
                    throw new Error('Submit the clean, current workspace checkpoint before completing a managed task.');
                }
            }
            const receipt = await session.complete(result);
            completed = true;
            lease.stop();
            return receipt;
        };
        const result=lease.signal?.aborted?{status:'cancelled'}:await executor({
            identity:id,workspace,task:claim.task,inputs:claim.inputs??[],managed:Boolean(claim.dependencySnapshot),
            signal:lease.signal,options,captureArtifact,submitArtifact,completeTask,
        });
        // A provider may be unable to stop. Do not relinquish its authority
        // automatically and never assume an exit code proves task correctness.
        const checkpoint=await checkpointWorkspace(id,env);
        if(unresolvedProcess(readProcessRecord(id,env))||result?.status==='termination-unconfirmed')
            return {status:'review-required',checkpoint};
        if(completed)return {status:'completed',checkpoint};
        if (lease.lost) return { status: 'review-required', checkpoint, reason: lease.lost };
        const note='Runner stopped; local work retained. Review checkpoint '+checkpoint.checkpointId+' before resuming.';
        try{await authorizeAttempt(id);await session.pause({note});}
        catch{return {status:'checkpoint-retained',checkpoint};}
        return {status:'paused-for-review',checkpoint,processStatus:typeof result?.status==='string'?result.status:'unknown'};
    }finally{release();}
}
