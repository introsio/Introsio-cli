// Conservative provider capabilities. Discovery never launches executables or reads credentials.
import fs from 'node:fs';
import path from 'node:path';
import { inspectWorkspace, provisionWorkspace } from '../workspaceManager.mjs';
import { runWorkspaceProcess } from '../supervisedProcess.mjs';

const PROVIDERS = Object.freeze({
    codex: 'codex', claude: 'claude', gemini: 'gemini', cursor: 'cursor',
    opencode: 'opencode', vscode: 'code', windsurf: 'windsurf',
});
function installed(command, env) {
    const names = process.platform === 'win32' ? [command+'.exe',command+'.cmd',command+'.bat'] : [command];
    return (env.PATH ?? env.Path ?? '').split(path.delimiter).filter(dir=>path.isAbsolute(dir)).some(dir=>names.some(name=>{
        try {
            const file=path.join(dir,name);
            if(!fs.statSync(file).isFile()) return false;
            fs.accessSync(file,process.platform==='win32'?fs.constants.F_OK:fs.constants.X_OK);
            return true;
        } catch { return false; }
    }));
}
export function discoverProviders(env=process.env) {
    return Object.entries(PROVIDERS).map(([id,command])=>({
        id, installed:installed(command,env), mode:'manual',
        capabilities:{ launch:false, checkpoint:true, stop:false, resume:true, health:true },
    }));
}
export function manualProvider(id) {
    if(!Object.hasOwn(PROVIDERS,id)) throw new Error('Unknown coding-agent provider.');
    return Object.freeze({
        id,
        discover:env=>discoverProviders(env).find(p=>p.id===id),
        async launch(packet,options) {
            const workspace=await provisionWorkspace(packet,options);
            return { mode:'manual', provider:id, workspace, instructions:'Open the verified workspace in your agent, connect Introsio, and use the authorized execution attempt. Automatic launch is not supported by this adapter.' };
        },
        checkpoint:(identity,env)=>inspectWorkspace(identity,env),
        stop:()=>({mode:'manual',stopped:false,instructions:'Stop the agent in its own application. Preserve the workspace and report its checkpoint before releasing the lease.'}),
        resume(packet,options){return this.launch(packet,options);},
        health:(identity,env)=>inspectWorkspace(identity,env),
    });
}

/** The host supplies a fixed native executable and an explicit outcome reader. */
export function nativeProvider({ executable, args = [], prepare, readResult, timeoutMs, publishManagedArtifacts = false } = {}) {
    if (typeof executable !== 'string' || !path.isAbsolute(executable) || !Array.isArray(args) ||
        (prepare !== undefined && typeof prepare !== 'function') || typeof readResult !== 'function' || typeof publishManagedArtifacts !== 'boolean') {
        throw new Error('A trusted native executable, argument list and result reader are required.');
    }
    const commandArgs = [...args];
    return Object.freeze({
        capabilities: Object.freeze({ launch: true, resume: false }),
        async execute({ identity, workspace, task, signal, options, managed, submitArtifact, completeTask }) {
            if (managed && !publishManagedArtifacts) return { status: 'managed-publication-disabled' };
            if (prepare) await prepare({ identity, workspace, task, signal });
            const processResult = await runWorkspaceProcess(identity, { ...options, signal, executable, args: commandArgs, timeoutMs });
            if (processResult.status !== 'exited' || signal?.aborted) return processResult;
            const report = await readResult({ identity, workspace, task, signal });
            if (signal?.aborted || !report?.outcome) return processResult;
            if (managed) {
                if (!report.artifact?.handover) return { status: 'managed-handover-missing' };
                await submitArtifact(report.artifact);
            }
            await completeTask({ outcome: report.outcome, completedSubtasks: report.completedSubtasks });
            return processResult;
        },
    });
}
