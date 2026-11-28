// Supervised child process primitive for locally trusted adapters only.
// No shell, no inherited secrets, no launch command taken from a server packet.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { acquireLock } from '../lib/lock.mjs';
import { attemptIdentity, workspacePaths } from './workspaceJournal.mjs';
import { provisionWorkspace } from './workspaceManager.mjs';
import { prepareResources, isolatedEnvironment } from './workspaceResources.mjs';
import { classifyAuthority } from './workspaceRecovery.mjs';
import { beginProcessRecord,finishProcessRecord } from './processJournal.mjs';

const MAX_TIMEOUT = 60 * 60 * 1000;
function validateCommand(executable, args) {
    if (typeof executable !== 'string' || !path.isAbsolute(executable) ||
        !Array.isArray(args) || args.length > 128 ||
        args.some(a => typeof a !== 'string' || a.length > 32768 || a.includes('\0'))) throw new Error('Trusted absolute executable and bounded argument vector required.');
    const actual = fs.realpathSync.native(executable);
    if (!fs.statSync(actual).isFile() ||
        (process.platform === 'win32' && path.extname(actual).toLowerCase() !== '.exe')) throw new Error('Executable must be a regular native binary.');
    fs.accessSync(actual, process.platform === 'win32' ? fs.constants.F_OK : fs.constants.X_OK);
    return actual;
}
function stopTree(child) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32') {
        // Do not kill a PID recovered from disk. Only the child owned by this
        // supervisor. taskkill is best effort; Windows Job Objects remain a gate.
        const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
        if (systemRoot && path.isAbsolute(systemRoot)) {
            spawnSync(path.join(systemRoot,'System32','taskkill.exe'), ['/pid',String(child.pid),'/T','/F'], {
                windowsHide:true, stdio:'ignore', timeout:5000, shell:false,
            });
        }
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
    } else {
        try { process.kill(-child.pid,'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } }
    }
}
function bounded(promise, ms) {
    let timer;
    return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Authority check timed out.')),ms);})]).finally(()=>clearTimeout(timer));
}
/** Only invoked with a verified transport and trusted local executable policy.
 * The authorization callback must check the live server attempt; it is not a
 * substitute for server-side lease enforcement. No credentials persisted. */
export async function runWorkspaceProcess(input, {
    env=process.env, authorizeAttempt, fetchCommit, executable, args=[],
    signal, timeoutMs=300000, heartbeatMs=5000, authorityTimeoutMs=5000,
}={}) {
    const identity=attemptIdentity(input);
    const command=validateCommand(executable,args);
    if (![timeoutMs,heartbeatMs,authorityTimeoutMs].every(Number.isSafeInteger) ||
        timeoutMs<100 || timeoutMs>MAX_TIMEOUT || heartbeatMs<100 || heartbeatMs>60000 ||
        authorityTimeoutMs<100 || authorityTimeoutMs>30000) throw new Error('Invalid supervision limits.');
    if (typeof authorizeAttempt!=='function') throw new Error('Verified server attempt authorization required.');
    if (signal?.aborted) return {status:'cancelled',code:null};
    const check=()=>bounded(Promise.resolve().then(()=>authorizeAttempt(identity)),authorityTimeoutMs);
    const workspace=await provisionWorkspace(identity,{env,authorizeAttempt:check,fetchCommit});
    const paths=workspacePaths(identity,env);
    const release=await acquireLock(path.join(paths.dir,'process'),{staleMs:Infinity,waitMs:1000});
    if(!release.acquired) throw new Error('Workspace process already supervised; retry only after it stops.');
    try {
        const resources=prepareResources(identity,env);
        const current=await check();
        // Provisioning validated repository identity. Re-read it rather than
        // trusting a repository value returned by a subsequent authority check.
        const { readJournal }=await import('./workspaceJournal.mjs');
        const journal=readJournal(paths.file);
        if(!journal||classifyAuthority(journal,current)!=='active') throw new Error('Attempt authorization lost before launch.');
        if(signal?.aborted) return {status:'cancelled',code:null};
        const processRecord=beginProcessRecord(identity,env);
        const result=await new Promise((resolve,reject)=>{
            let child;
            try {
                child=spawn(command,args,{
                    cwd:workspace.cwd, env:isolatedEnvironment(env,resources), shell:false,
                    detached:process.platform!=='win32',windowsHide:true,stdio:'ignore',
                });
            } catch { reject(new Error('Provider process could not start.'));return; }
            let settled=false,reason=null,heartbeat,deadline,killDeadline,checking=false;
            const finish=(code,status)=>{
                if(settled)return;
                settled=true;clearInterval(heartbeat);clearTimeout(deadline);clearTimeout(killDeadline);
                signal?.removeEventListener('abort',cancel);
                resolve({status,code});
            };
            const stop=status=>{
                if(settled||reason)return;
                reason=status;stopTree(child);
                // A failed termination must not masquerade as a successful stop.
                killDeadline=setTimeout(()=>finish(null,'termination-unconfirmed'),10000);
            };
            const cancel=()=>stop('cancelled');
            child.once('error',()=>finish(null,'launch-failed'));
            child.once('exit',(code)=>finish(code,reason??(code===0?'exited':'failed')));
            signal?.addEventListener('abort',cancel,{once:true});
            deadline=setTimeout(()=>stop('timed-out'),timeoutMs);
            heartbeat=setInterval(async()=>{
                if(settled||reason||checking)return;
                checking=true;
                try {
                    const response=await check();
                    if(classifyAuthority(journal,response)!=='active')stop('authority-lost');
                } catch { stop('authority-lost'); }
                finally { checking=false; }
            },heartbeatMs);
            if(signal?.aborted)cancel();
        });
        finishProcessRecord(identity,processRecord,result,env);
        return result;
    } finally {release();}
}
