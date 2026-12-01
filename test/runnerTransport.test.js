import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRunnerTransport,openRunnerSession} from '../runner/runnerTransport.mjs';
const projectId='0123456789abcdef01234567',taskId='111111111111111111111111',workerId='w-fixture',workerSession='a'.repeat(64);
const attempt={attemptId:'12345678-1234-4123-8123-123456789abc',fence:2,generation:0};
const pin={projectId,taskId,...attempt,baseSha:'b'.repeat(40),repository:'example/repo',active:true,expiresAt:new Date(Date.now()+60000).toISOString()};
test('transport fixes destination, rejects redirects, and validates matching response',async()=>{
    assert.throws(()=>createRunnerTransport({getAccessToken:()=> 'synthetic',url:'https://evil.example/mcp'}),/Unapproved/);
    const transport=createRunnerTransport({getAccessToken:()=> 'synthetic',fetchImpl:async(url,options)=>{
        assert.equal(url,'https://api.introsio.app/mcp?toolset=execute');
        assert.equal(options.redirect,'error');assert.equal(options.headers.authorization,'Bearer synthetic');
        const req=JSON.parse(options.body);
        return new Response(JSON.stringify({jsonrpc:'2.0',id:req.id,result:{content:[{type:'text',text:JSON.stringify(pin)}]}}),{headers:{'content-type':'application/json'}});
    }});
    assert.deepEqual(await transport.call('getWorkspaceAuthority',{}),pin);
    assert.deepEqual(await transport.call('recordWorkspaceArtifact',{}),pin);
    await assert.rejects(transport.call('deleteProject',{}),/Unsupported/);
    const invalid=createRunnerTransport({getAccessToken:()=> 'synthetic',fetchImpl:async()=>new Response(JSON.stringify({jsonrpc:'2.0',id:'foreign',result:{}}),{headers:{'content-type':'application/json'}})});
    await assert.rejects(invalid.call('getWorkspaceAuthority',{}));
});
test('runner binds exact worker and attempt, hides credential and refuses changed SHA',async()=>{
    let changed=false;
    const calls=[];
    const transport={async call(name,args){
        calls.push(name);
        if(name==='registerWorkerSession')return {projectId,protocolVersion:2,workerId,workerSession,expiresAt:pin.expiresAt};
        assert.equal(args.workerSession,workerSession);assert.equal(args.workerId,workerId);
        if(name==='claimTask')return {claimed:true,workerId,task:{id:taskId},attempt};
        if(name==='pinWorkspaceAttempt')return pin;
        if(name==='getWorkspaceAuthority')return {...pin,baseSha:changed?'c'.repeat(40):pin.baseSha};
        if(name==='recordWorkspaceArtifact'){
            assert.equal(args.taskId,taskId);
            assert.deepEqual(args.attempt,attempt);
            assert.ok(args.artifact?.headSha || args.verifyArtifactId === taskId);
            return {artifactId:taskId};
        }
        return {success:true};
    }};
    const session=await openRunnerSession({transport,projectId});
    const claim=await session.claim();
    assert.ok(!JSON.stringify(claim).includes(workerSession));assert.ok(!JSON.stringify(session).includes(workerSession));
    await assert.rejects(session.claim(),/unresolved/);
    assert.equal((await session.authorizeAttempt(claim.identity)).baseSha,pin.baseSha);
    assert.equal((await session.recordArtifact({headSha:'d'.repeat(40)})).artifactId,taskId);
    assert.equal((await session.verifyArtifact(taskId)).artifactId,taskId);
    changed=true;await assert.rejects(session.authorizeAttempt(claim.identity),/SHA changed/);
    await assert.rejects(session.close(),/Unresolved/);
    await session.pause({note:'Retain workspace'});await session.close();
    assert.deepEqual(calls,['registerWorkerSession','claimTask','pinWorkspaceAttempt','getWorkspaceAuthority','recordWorkspaceArtifact','recordWorkspaceArtifact','getWorkspaceAuthority','pauseTask','revokeWorkerSession']);
});
test('lost claim response retries the same private request key; pin failure blocks new claim',async()=>{
    const keys=[];let count=0;
    const session=await openRunnerSession({projectId,transport:{async call(name,args){
        if(name==='registerWorkerSession')return {projectId,protocolVersion:2,workerId,workerSession,expiresAt:pin.expiresAt};
        if(name==='claimTask'){keys.push(args.claimKey);if(++count===1)throw new Error('lost');return {claimed:true,workerId,task:{id:taskId},attempt};}
        throw new Error('pin offline');
    }}});
    await assert.rejects(session.claim(),/lost/);await assert.rejects(session.claim(),/pin offline/);
    assert.equal(keys[0],keys[1]);await assert.rejects(session.claim(),/unresolved/);
});
