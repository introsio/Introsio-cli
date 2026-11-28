// Never store PIDs or credentials. An unresolved launch record blocks automatic
// relaunch after a crash, even if the operating system reused the original PID.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { writeJson } from '../lib/jsonFile.mjs';
import { workspacePaths } from './workspaceJournal.mjs';

const STATES=new Set(['launching','exited','failed','launch-failed','cancelled','timed-out','authority-lost','termination-unconfirmed']);
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function fileFor(identity,env) {
    const paths=workspacePaths(identity,env);
    return paths?path.join(paths.dir,'process.json'):null;
}
export function readProcessRecord(identity,env=process.env) {
    const file=fileFor(identity,env);
    if(!file)return null;
    const stat=fs.lstatSync(file,{throwIfNoEntry:false});
    if(!stat)return null;
    if(!stat.isFile()||stat.isSymbolicLink()||stat.nlink!==1||
        (process.platform!=='win32'&&(stat.mode&0o077)))throw new Error('Unsafe process journal.');
    let row;
    try {row=JSON.parse(fs.readFileSync(file,'utf8'));}catch{throw new Error('Corrupt process journal; inspect manually.');}
    if(row?.version!==1||!UUID.test(row.runId??'')||!STATES.has(row.state)||
        !Number.isFinite(Date.parse(row.startedAt)))throw new Error('Invalid process journal.');
    return row;
}
export function unresolvedProcess(row){return row?.state==='launching'||row?.state==='termination-unconfirmed';}
export function beginProcessRecord(identity,env=process.env) {
    if(unresolvedProcess(readProcessRecord(identity,env)))throw new Error('Previous process termination is unverified; inspect manually before relaunch.');
    const file=fileFor(identity,env);
    if(!file)throw new Error('Workspace journal missing.');
    const record={version:1,runId:randomUUID(),state:'launching',startedAt:new Date().toISOString()};
    writeJson(file,record,{mode:0o600,durable:true});
    return record;
}
export function finishProcessRecord(identity,record,result,env=process.env) {
    const current=readProcessRecord(identity,env);
    if(current?.runId!==record.runId||current.state!=='launching'||!STATES.has(result.status)||result.status==='launching')
        throw new Error('Process journal changed; inspect manually.');
    writeJson(fileFor(identity,env),{...record,state:result.status,finishedAt:new Date().toISOString(),code:Number.isInteger(result.code)?result.code:null},{mode:0o600,durable:true});
}
