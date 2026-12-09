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
    let publicationAllowed=false;
    const calls=[];
    const transport={async call(name,args){
        calls.push(name);
        if(name==='registerWorkerSession')return {projectId,protocolVersion:2,workerId,workerSession,expiresAt:pin.expiresAt};
        assert.equal(args.workerSession,workerSession);assert.equal(args.workerId,workerId);
        if(name==='claimTask')return {claimed:true,workerId,task:{id:taskId},attempt};
        if(name==='pinWorkspaceAttempt')return pin;
        if(name==='getWorkspaceAuthority')return {...pin,baseSha:changed?'c'.repeat(40):pin.baseSha,
            ...(args.publication && publicationAllowed && { publicationAllowed: true })};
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
    await assert.rejects(session.authorizeAttempt(claim.identity, { publication: true }), /Checkpoint publication is unavailable/);
    publicationAllowed = true;
    assert.equal((await session.authorizeAttempt(claim.identity, { publication: true })).publicationAllowed, true);
    assert.equal((await session.recordArtifact({headSha:'d'.repeat(40)})).artifactId,taskId);
    assert.equal((await session.verifyArtifact(taskId)).artifactId,taskId);
    changed=true;await assert.rejects(session.authorizeAttempt(claim.identity),/SHA changed/);
    await assert.rejects(session.close(),/Unresolved/);
    await session.pause({note:'Retain workspace'});await session.close();
    assert.deepEqual(calls,['registerWorkerSession','claimTask','pinWorkspaceAttempt','getWorkspaceAuthority','getWorkspaceAuthority','getWorkspaceAuthority','recordWorkspaceArtifact','recordWorkspaceArtifact','getWorkspaceAuthority','pauseTask','revokeWorkerSession']);
});
test('lost claim response retries the same private request key; pin failure blocks new claim',async()=>{
    const keys=[];let count=0;
    const session=await openRunnerSession({projectId,transport:{async call(name,args){
        if(name==='registerWorkerSession')return {projectId,protocolVersion:2,workerId,workerSession,expiresAt:pin.expiresAt};
        if(name==='claimTask'){keys.push(args.claimKey);if(++count===1)throw new Error('lost');return {claimed:true,workerId,task:{id:taskId},attempt};}
        throw new Error('pin offline');
    }}});
    await assert.rejects(session.claim(),/lost/);
    await assert.rejects(session.claim({ taskId }),/Retry the original claim/);
    await assert.rejects(session.claim(),/pin offline/);
    assert.equal(keys[0],keys[1]);await assert.rejects(session.claim(),/unresolved/);
});

test('a replay without authority cannot pin a workspace and the next claim uses a new key', async () => {
    const keys = [];
    const assignment = { taskId, workerId, attempt };
    const session = await openRunnerSession({ projectId, transport: { async call(name, args) {
        if (name === 'registerWorkerSession') return { projectId, protocolVersion: 2, workerId, workerSession, expiresAt: pin.expiresAt };
        assert.equal(name, 'claimTask');
        keys.push(args.claimKey);
        if (keys.length === 1) throw new Error('lost response');
        if (keys.length === 2) return { claimed: false, reason: 'assignment_inactive', authority: 'inactive', assignment };
        return { claimed: false, reason: 'done' };
    } } });
    await assert.rejects(session.claim(), /lost response/);
    assert.deepEqual(await session.claim(), { claimed: false, reason: 'assignment_inactive', authority: 'inactive', assignment });
    assert.deepEqual(await session.claim(), { claimed: false, reason: 'done' });
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[1], keys[2]);
});

test('a lost completion response replays the exact UUID and payload while the workspace remains held', async () => {
    const requests = [];
    const receipt = { task: { id: taskId, completed: true }, nowReady: ['next'] };
    const session = await openRunnerSession({ projectId, transport: { async call(name, args) {
        if (name === 'registerWorkerSession') return { projectId, protocolVersion: 2, workerId, workerSession, expiresAt: pin.expiresAt };
        if (name === 'claimTask') return { claimed: true, workerId, task: { id: taskId }, attempt };
        if (name === 'pinWorkspaceAttempt') return pin;
        if (name === 'renewWorkspaceAttempt') {
            assert.deepEqual(args.attempt, attempt);
            return { ...pin, expiresAt: new Date(Date.now() + 90000).toISOString() };
        }
        assert.equal(name, 'completeTask');
        requests.push(args);
        if (requests.length <= 2) throw Object.assign(new Error('Response lost'), { code: 'RUNNER_TRANSPORT_ERROR' });
        return receipt;
    } } });
    const claim = await session.claim();
    assert.ok(Date.parse((await session.renewAttempt(claim.identity)).expiresAt) > Date.parse(claim.leaseExpiresAt));
    const completion = { outcome: { summary: 'Done' }, completedSubtasks: [taskId] };
    await assert.rejects(session.complete(completion), /Response lost/);
    await assert.rejects(session.complete({ outcome: { summary: 'Changed' } }), /original completion/);
    assert.deepEqual(await session.complete(completion), receipt);
    assert.match(requests[0].requestId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(requests, Array(3).fill(requests[0]));
});

test('wait propagates cancellation, rejects cursor rollback, and cannot overlap an attempt',async()=>{
    const controller=new AbortController();
    let cursor=3,confirm=false;
    const session=await openRunnerSession({projectId,transport:{async call(name,args,options){
        if(name==='registerWorkerSession')return {projectId,protocolVersion:2,workerId,workerSession,expiresAt:pin.expiresAt};
        if(name==='waitForWork'){assert.equal(options.signal,controller.signal);return {reason:'ready',cursor};}
        if(name==='claimTask')return {claimed:true,workerId,task:{id:taskId},attempt};
        if(name==='pinWorkspaceAttempt')return pin;
        if(name==='completeTask')return {task:{id:taskId,completed:confirm}};
        return {success:true};
    }}});
    assert.equal((await session.wait(2,{signal:controller.signal})).cursor,3);
    cursor=1;await assert.rejects(session.wait(2,{signal:controller.signal}),/Invalid wake cursor/);
    await session.claim();
    await assert.rejects(session.wait(),/Resolve active work/);
    await assert.rejects(session.complete({outcome:{}}),/not confirmed/);
    await assert.rejects(session.close(),/Unresolved/);
    confirm=true;await session.complete({outcome:{}});await session.close();
});

test('a waiting runner can read an integrated artifact without a workspace claim', async () => {
    const artifactId = 'd'.repeat(24);
    const runner = await openRunnerSession({ projectId, transport: { async call(name, args) {
        if (name === 'registerWorkerSession') return { projectId, protocolVersion: 2, workerId, workerSession, expiresAt: pin.expiresAt };
        if (name === 'waitForWork') {
            assert.equal(args.taskId, taskId);
            return { reason: 'inputs_updated', cursor: 1, inputProgress: { integrated: [{ artifactId }] } };
        }
        assert.equal(name, 'getTaskArtifact');
        assert.equal(args.projectId, projectId);
        assert.equal(args.artifactId, artifactId);
        assert.equal(args.section, 'summary');
        assert.equal(args.workerSession, undefined);
        return { handover: { summary: 'A implements the interface' } };
    } } });
    assert.equal((await runner.wait(0, { taskId })).reason, 'inputs_updated');
    assert.equal((await runner.readArtifact(artifactId)).handover.summary, 'A implements the interface');
});
