// Stateless MCP transport. The bearer is supplied in memory by the authorized
// host; it is never written to disk, passed to an agent, or sent to a redirect.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { attemptIdentity } from './workspaceJournal.mjs';
const DEFAULT='https://api.introsio.app/mcp?toolset=execute';
const ALLOWED=new Set(['registerWorkerSession','renewWorkerSession','revokeWorkerSession','claimTask','waitForWork','pinWorkspaceAttempt','getWorkspaceAuthority','renewWorkspaceAttempt','getTaskArtifact','recordWorkspaceArtifact','pauseTask','completeTask','updateSubtask']);
const ID=/^[a-f0-9]{24}$/;
const TOKEN=/^[a-f0-9]{64}$/;
const MAX_BYTES=2*1024*1024;
const ambiguous = failure => !failure.code || ['RUNNER_HTTP_ERROR', 'RUNNER_TRANSPORT_ERROR'].includes(failure.code);
function error(message,code='RUNNER_TRANSPORT_ERROR'){return Object.assign(new Error(message),{code});}
function endpoint(value,allowLoopback){
    const url=new URL(value);
    if(url.username||url.password||url.hash||url.pathname!=='/mcp'||
        !(url.protocol==='https:'&&url.hostname==='api.introsio.app'&&!url.port||
          allowLoopback&&url.protocol==='http:'&&url.hostname==='127.0.0.1'))
        throw error('Unapproved MCP endpoint.');
    url.search='?toolset=execute';
    return url.href;
}
async function readBounded(response){
    if(!response.body)throw error('Empty server response.');
    const reader=response.body.getReader();let size=0;const chunks=[];
    try {
        for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES)throw error('Server response exceeds limit.');chunks.push(Buffer.from(value));}
    }finally{await reader.cancel().catch(()=>{});}
    return Buffer.concat(chunks).toString('utf8');
}
function decode(text,contentType,id){
    const parse=value=>{try{return JSON.parse(value);}catch{throw error('Malformed MCP response.');}};
    let frames;
    if(contentType.startsWith('text/event-stream')){
        frames=text.replace(/\r\n/g,'\n').split('\n\n').map(frame=>frame.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')).filter(Boolean).map(parse);
    }else if(contentType.startsWith('application/json'))frames=[parse(text)];
    else throw error('Unexpected MCP response type.');
    const matches=frames.filter(f=>f?.jsonrpc==='2.0'&&f.id===id);
    if(matches.length!==1||matches[0].error)throw error('MCP request refused or response did not match.');
    const result=matches[0].result;
    if(!result||!Array.isArray(result.content)||result.content.length!==1||result.content[0].type!=='text')throw error('Invalid tool response.');
    const body=parse(result.content[0].text);
    if(result.isError||body?.success===false)throw error('Introsio refused runner operation.',typeof body?.code==='string'&&/^[A-Z0-9_]{1,64}$/.test(body.code)?body.code:'RUNNER_REFUSED');
    return body;
}
export function createRunnerTransport({getAccessToken,url=DEFAULT,allowLoopback=false,timeoutMs=15000,fetchImpl=fetch}={}){
    if(typeof getAccessToken!=='function'||!Number.isSafeInteger(timeoutMs)||timeoutMs<100||timeoutMs>60000)throw error('Invalid runner transport configuration.');
    const target=endpoint(url,allowLoopback);
    return Object.freeze({async call(name,args,{signal}={}){
        if(!ALLOWED.has(name))throw error('Unsupported runner operation.');
        const bearer=await getAccessToken();
        if(typeof bearer!=='string'||!bearer||bearer.length>16384||/[\s]/.test(bearer))throw error('Valid OAuth access token required.');
        const id=randomUUID(),controller=new AbortController();
        const abort=()=>controller.abort();
        signal?.addEventListener('abort',abort,{once:true});
        if(signal?.aborted)controller.abort();
        const deadline=name==='waitForWork'?Math.max(timeoutMs,Math.min(30000,((args.timeoutSeconds??20)+5)*1000)):timeoutMs;
        const timer=setTimeout(()=>controller.abort(),deadline);
        try{
            const response=await fetchImpl(target,{method:'POST',redirect:'error',signal:controller.signal,
                headers:{authorization:'Bearer '+bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},
                body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:args}})});
            if(response.status!==200){await response.body?.cancel().catch(()=>{});throw error('MCP HTTP request refused.',response.status===401?'RUNNER_UNAUTHENTICATED':'RUNNER_HTTP_ERROR');}
            return decode(await readBounded(response),response.headers.get('content-type')??'',id);
        }catch(e){if(e?.code?.startsWith('RUNNER_')||/^[A-Z0-9_]{1,64}$/.test(e?.code??''))throw error('Runner request failed.',e.code);throw error('Runner request failed.');}
        finally{clearTimeout(timer);signal?.removeEventListener('abort',abort);}
    }});
}
export async function openRunnerSession({transport,projectId,profile}){
    if(typeof projectId!=='string'||!ID.test(projectId)||typeof transport?.call!=='function')throw error('Invalid runner project.');
    const registered=await transport.call('registerWorkerSession',{projectId,protocolVersion:2,...(profile?{profile}:{})});
    if(registered?.protocolVersion!==2||registered.projectId!==projectId||!TOKEN.test(registered.workerSession??'')||
        typeof registered.workerId!=='string'||!/^[A-Za-z0-9._:-]{1,64}$/.test(registered.workerId)||
        !(Date.parse(registered.expiresAt)>Date.now()))throw error('Protocol v2 worker registration required.');
    // The credential is private to this closure. Never return it from session APIs.
    const auth={workerSession:registered.workerSession,workerId:registered.workerId};
    let closed=false,held=null,pendingClaim=null,pendingCompletion=null,busy=false,waiting=false;
    function live(){if(closed)throw error('Runner session closed.');}
    const call=(name,args,options)=>{live();return transport.call(name,{...args,...auth},options);};
    function ref(identity){return {projectId,taskId:identity.taskId,attempt:{attemptId:identity.attemptId,fence:identity.fence,generation:identity.generation}};}
    function verify(packet,expected){
        const id=attemptIdentity(packet);
        if(id.projectId!==projectId||id.taskId!==expected.taskId||id.attemptId!==expected.attemptId||
            id.fence!==expected.fence||id.generation!==expected.generation||packet.active!==true||
            !(Date.parse(packet.expiresAt)>Date.now()))throw error('Server returned invalid workspace authority.');
        return id;
    }
    const session={
        workerId:registered.workerId,projectId,
        async claim(options={}){
            live();if(busy||held||waiting)throw error('Worker already has an unresolved claim or wait.');
            const taskId=options.taskId??null;
            const resume=taskId!==null&&options.resume===true;
            if(pendingClaim&&(pendingClaim.taskId!==taskId||pendingClaim.resume!==resume))throw error('Retry the original claim before changing the requested work.');
            busy=true;pendingClaim??={taskId,resume,claimKey:randomUUID()};
            try{
                const response=await call('claimTask',{projectId,claimKey:pendingClaim.claimKey,...(taskId?{taskId,resume}:{})});
                if(response?.claimed===false){
                    pendingClaim=null;
                    return {claimed:false,reason:String(response.reason??'unavailable'),
                        ...(response.reason==='assignment_inactive'&&{authority:'inactive',assignment:response.assignment})};
                }
                if(response?.claimed!==true||response.workerId!==auth.workerId||!ID.test(response.task?.id??''))throw error('Invalid claim response.');
                const a=response.attempt;
                const expected={taskId:response.task.id,attemptId:a?.attemptId,fence:a?.fence,generation:a?.generation};
                // Retain the exact attempt even if pinning fails. No other
                // claim is permitted until recovery resolves it.
                held=expected;
                const pin=await call('pinWorkspaceAttempt',ref(expected));
                const id=verify(pin,expected);
                held=id;pendingClaim=null;
                return {claimed:true,identity:id,repository:pin.repository,task:response.task,inputs:response.inputs??[],
                    leaseExpiresAt:pin.expiresAt,dependencySnapshot:pin.dependencySnapshot??response.dependencySnapshot};
            }finally{busy=false;}
        },
        async wait(cursor=0,{signal,timeoutSeconds=20,taskId}={}){
            live();if(held||busy||pendingClaim||waiting)throw error('Resolve active work before waiting.');
            waiting=true;
            try{
                const response=await call('waitForWork',{projectId,cursor,timeoutSeconds,...(taskId && {taskId})},{signal});
                if(!Number.isSafeInteger(response?.cursor)||response.cursor<cursor||typeof response.reason!=='string')throw error('Invalid wake cursor.');
                return response;
            }finally{waiting=false;}
        },
        async readArtifact(artifactId, { section = 'summary', path, offset, limit, signal } = {}) {
            live();
            if (!ID.test(artifactId ?? '')) throw error('A valid task artifact ID is required.');
            return transport.call('getTaskArtifact', { projectId, artifactId, section, path, offset, limit }, { signal });
        },
        async authorizeAttempt(identity, { publication = false } = {}){
            const id=attemptIdentity(identity);
            if(!held||!Object.keys(id).every(k=>held[k]===id[k]))throw error('Attempt is not held by this runner.');
            const packet=await call('getWorkspaceAuthority', { ...ref(id), ...(publication && { publication: true }) });
            if(verify(packet,id).baseSha!==id.baseSha)throw error('Pinned SHA changed.');
            if (publication && packet.publicationAllowed !== true) throw error('Checkpoint publication is unavailable for this attempt.');
            return packet;
        },
        async renewAttempt(identity, { signal } = {}) {
            const id = attemptIdentity(identity);
            if (!held || !Object.keys(id).every(key => held[key] === id[key])) throw error('Attempt is not held by this runner.');
            const packet = await call('renewWorkspaceAttempt', ref(id), { signal });
            if (verify(packet, id).baseSha !== id.baseSha) throw error('Pinned SHA changed.');
            return packet;
        },
        async recordArtifact(artifact) {
            if (!held || busy) throw error('No stable held attempt.');
            return call('recordWorkspaceArtifact', { ...ref(held), artifact });
        },
        async verifyArtifact(artifactId) {
            if (!held || busy || typeof artifactId !== 'string' || !ID.test(artifactId)) throw error('A held attempt and artifact ID are required.');
            return call('recordWorkspaceArtifact', { ...ref(held), verifyArtifactId: artifactId });
        },
        async renew(profile){return call('renewWorkerSession',profile?{profile}:{});},
        async complete({outcome,completedSubtasks=[]}){
            if(!held||busy||waiting)throw error('No stable held attempt.');
            const payload = { ...ref(held), outcome, completedSubtasks };
            if (pendingCompletion && !isDeepStrictEqual(payload, pendingCompletion.payload)) {
                throw error('Retry the original completion before changing its payload.');
            }
            const alreadyPending = Boolean(pendingCompletion);
            pendingCompletion ??= { payload: structuredClone(payload), requestId: randomUUID() };
            const request = { ...pendingCompletion.payload, requestId: pendingCompletion.requestId };
            busy = true;
            try {
                let result;
                try { result = await call('completeTask', request); }
                catch (failure) {
                    if (!ambiguous(failure)) {
                        if (!alreadyPending) pendingCompletion = null;
                        throw failure;
                    }
                    result = await call('completeTask', request);
                }
                if (result?.task?.id !== held.taskId || result.task.completed !== true) throw error('Completion was not confirmed by the server.');
                held = null; pendingClaim = null; pendingCompletion = null;
                return result;
            } finally { busy = false; }
        },
        async pause(handoff){
            if(!held||busy)throw error('No stable held attempt.');
            if (pendingCompletion) throw error('Resolve the pending completion before pausing this attempt.');
            const {taskId,attempt}=ref(held);
            const result=await call('pauseTask',{taskId,attempt,handoff,release:false});
            held=null;pendingClaim=null;return result;
        },
        async close(){
            if(held||busy||pendingClaim||waiting)throw error('Unresolved claim or wait; preserve it before closing.');
            const result=await call('revokeWorkerSession',{});closed=true;return result;
        }
    };
    return Object.freeze(session);
}
