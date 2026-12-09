import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { linkProject } from '../runner/projectLinks.mjs';
import { provisionWorkspace,listWorkspaces } from '../runner/workspaceManager.mjs';
import { workspacePaths,readJournal,saveJournal } from '../runner/workspaceJournal.mjs';
import { runWorkspaceProcess } from '../runner/supervisedProcess.mjs';
import { runWorkerOnce } from '../runner/runnerController.mjs';
import { runWorkerLoop } from '../runner/runnerLoop.mjs';
import { captureWorkspaceArtifact } from '../runner/workspaceArtifacts.mjs';
import { beginProcessRecord,readProcessRecord } from '../runner/processJournal.mjs';
import { nativeProvider } from '../runner/providers/index.mjs';
const projectId='0123456789abcdef01234567',repository='example/repo';
const git=(cwd,...args)=>execFileSync('git',args,{cwd,stdio:['ignore','pipe','pipe']}).toString().trim();
async function fixture(t) {
    const temp=fs.mkdtempSync(path.join(os.tmpdir(),'introsio-workspace-'));
    t.after(()=>fs.rmSync(temp,{recursive:true,force:true}));
    const root=path.join(temp,'human repo');fs.mkdirSync(root);
    git(root,'init');git(root,'config','user.name','Fixture');git(root,'config','user.email','fixture@example.invalid');
    fs.writeFileSync(path.join(root,'tracked.txt'),'base');git(root,'add','.');git(root,'commit','-m','base');
    const baseSha=git(root,'rev-parse','HEAD');
    git(root,'remote','add','origin','https://github.com/example/repo.git');
    const env={...process.env,INTROSIO_HOME:path.join(temp,'state')};
    await linkProject({id:projectId,root,repository},env);
    const make=(taskId='111111111111111111111111')=>({projectId,taskId,attemptId:randomUUID(),baseSha,fence:1,generation:0});
    const opts={env,authorizeAttempt:async id=>({...id,repository,active:true,expiresAt:new Date(Date.now()+60000).toISOString()}),fetchCommit:async()=>{}};
    return {root,env,make,opts};
}
test('two worktrees have independent indices and preserve dirty human checkout',async t=>{
    const {root,env,make,opts}=await fixture(t);
    fs.writeFileSync(path.join(root,'tracked.txt'),'human dirty');
    git(root,'add','tracked.txt');
    const before=git(root,'status','--porcelain'),head=git(root,'rev-parse','HEAD');
    const a=make(),b=make('222222222222222222222222');
    const [x,y]=await Promise.all([provisionWorkspace(a,opts),provisionWorkspace(b,opts)]);
    assert.notEqual(x.cwd,y.cwd);
    assert.notEqual(git(x.cwd,'rev-parse','--git-path','index'),git(y.cwd,'rev-parse','--git-path','index'));
    fs.writeFileSync(path.join(x.cwd,'tracked.txt'),'worker A');
    git(x.cwd,'add','tracked.txt');
    assert.equal(fs.readFileSync(path.join(y.cwd,'tracked.txt'),'utf8'),'base');
    assert.equal(git(y.cwd,'status','--porcelain'),'');
    assert.equal(git(root,'status','--porcelain'),before);
    assert.equal(git(root,'rev-parse','HEAD'),head);
    assert.equal(fs.readFileSync(path.join(root,'tracked.txt'),'utf8'),'human dirty');
    assert.equal((await provisionWorkspace(a,opts)).reused,true);
    assert.equal(fs.readFileSync(path.join(x.cwd,'tracked.txt'),'utf8'),'worker A');
    assert.equal(listWorkspaces(env).find(w=>w.attemptId===a.attemptId).dirty,true);
});
test('authorization, traversal and foreign attempts fail closed',async t=>{
    const {env,make,opts}=await fixture(t);
    const a=make();
    await assert.rejects(provisionWorkspace(a,{env}),/authorization/);
    await assert.rejects(provisionWorkspace({...a,taskId:'../escape'},opts),/Invalid/);
    await assert.rejects(provisionWorkspace(a,{...opts,authorizeAttempt:async id=>({...await opts.authorizeAttempt(id),active:false})}),/stale/);
    await assert.rejects(provisionWorkspace(a,{...opts,authorizeAttempt:async id=>({...await opts.authorizeAttempt(id),repository:'other/repo'})}),/does not match/);
    assert.equal(listWorkspaces(env).length,0);
});

test('slow object fetch does not hold the worktree mutation lock', { timeout: 45000 }, async t => {
    const { make, opts } = await fixture(t);
    const slowId = make(), fastId = make('222222222222222222222222');
    let startFetch, finishFetch;
    const entered = new Promise(resolve => { startFetch = resolve; });
    const resume = new Promise(resolve => { finishFetch = resolve; });
    const slow = provisionWorkspace(slowId, { ...opts, fetchCommit: async () => { startFetch(); await resume; } });
    await Promise.race([entered, slow]);
    try {
        const fast = await provisionWorkspace(fastId, opts);
        assert.equal(fast.taskId, fastId.taskId);
    } finally {
        finishFetch();
        await slow;
    }
});

test('reserved dependency commits are fetched exactly and changed reservations preserve active work',async t=>{
    const {root,make,opts}=await fixture(t);
    const artifactHead=git(root,'rev-parse','HEAD');
    fs.writeFileSync(path.join(root,'dependency.txt'),'verified dependency');
    git(root,'add','.');git(root,'commit','-m','integrate dependency');
    const integrationSha=git(root,'rev-parse','HEAD');
    const id={...make(),baseSha:integrationSha};
    let snapshot={baseSha:integrationSha,signature:'a'.repeat(64),inputs:[{integrationSha,artifactHeadSha:artifactHead}]};
    const fetched=[];
    const options={...opts,authorizeAttempt:async identity=>({...await opts.authorizeAttempt(identity),dependencySnapshot:snapshot}),
        fetchCommit:async(_link,identity)=>{fetched.push(identity.baseSha);}};
    const workspace=await provisionWorkspace(id,options);
    assert.deepEqual(fetched,[integrationSha,integrationSha,artifactHead]);
    assert.equal(fs.readFileSync(path.join(workspace.cwd,'dependency.txt'),'utf8'),'verified dependency');
    fs.writeFileSync(path.join(workspace.cwd,'local.txt'),'retain active work');
    snapshot={...snapshot,signature:'b'.repeat(64)};
    await assert.rejects(provisionWorkspace(id,options),/Dependency reservation changed/);
    assert.equal(git(workspace.cwd,'rev-parse','HEAD'),integrationSha);
    assert.equal(fs.readFileSync(path.join(workspace.cwd,'local.txt'),'utf8'),'retain active work');
});

test('a dependency commit absent from the reserved base prevents launch',async t=>{
    const {root,make,opts}=await fixture(t);
    const id=make();
    fs.writeFileSync(path.join(root,'future.txt'),'future');
    git(root,'add','.');git(root,'commit','-m','later dependency');
    const future=git(root,'rev-parse','HEAD');
    await assert.rejects(provisionWorkspace(id,{...opts,authorizeAttempt:async identity=>({...await opts.authorizeAttempt(identity),
        dependencySnapshot:{baseSha:id.baseSha,signature:'a'.repeat(64),inputs:[{integrationSha:future,artifactHeadSha:future}]}})}),/does not contain/);
});
test('interrupted provisioning preserves unexpected dirty files and quarantines',async t=>{
    const {env,make,opts}=await fixture(t);
    const a=make(), x=await provisionWorkspace(a,opts);
    const paths=workspacePaths(a,env);
    const record=readJournal(paths.file);
    saveJournal(paths.file,{...record,state:'provisioning'});
    fs.writeFileSync(path.join(x.cwd,'unsaved.txt'),'retain me');
    await assert.rejects(provisionWorkspace(a,opts),/unexpected work/);
    assert.equal(fs.readFileSync(path.join(x.cwd,'unsaved.txt'),'utf8'),'retain me');
    assert.equal(readJournal(paths.file).state,'quarantined');
});
test('ready checkout retains unpushed commits',async t=>{
    const {env,make,opts}=await fixture(t);
    const a=make(),x=await provisionWorkspace(a,opts);
    fs.writeFileSync(path.join(x.cwd,'extra.txt'),'unpushed');
    git(x.cwd,'add','.');git(x.cwd,'commit','-m','local only');
    assert.equal(listWorkspaces(env)[0].unpushed,true);
    assert.equal((await provisionWorkspace(a,opts)).reused,true);
    assert.equal(fs.readFileSync(path.join(x.cwd,'extra.txt'),'utf8'),'unpushed');
});


test('supervised process runs in isolated cwd, filters secrets, and times out safely',async t=>{
    const {env,make,opts,root}=await fixture(t);
    const a=make();
    const result=await runWorkspaceProcess(a,{...opts,env:{...env,API_KEY:'do-not-inherit'},executable:process.execPath,args:['-e',"require('fs').writeFileSync('child.json',JSON.stringify({cwd:process.cwd(),secret:process.env.API_KEY,home:process.env.HOME,build:process.env.INTROSIO_BUILD_DIR}))"]});
    assert.equal(result.status,'exited');
    const paths=workspacePaths(a,env);
    const data=JSON.parse(fs.readFileSync(path.join(paths.checkout,'child.json'),'utf8'));
    assert.equal(data.secret,undefined);
    assert.equal(fs.realpathSync(data.cwd),fs.realpathSync(paths.checkout));
    assert.ok(data.home.startsWith(paths.dir));
    assert.ok(data.build.startsWith(paths.dir));
    assert.equal(fs.existsSync(path.join(root,'child.json')),false);
    const timeout=await runWorkspaceProcess(a,{...opts,executable:process.execPath,args:['-e','setInterval(()=>{},1000)'],timeoutMs:300});
    assert.equal(timeout.status,'timed-out');
    assert.equal(readProcessRecord(a,env).state,'timed-out');
    assert.equal(fs.existsSync(path.join(paths.checkout,'child.json')),true);
});
test('supervisor stops on lost server authority; preserves local work',async t=>{
    const {env,make,opts}=await fixture(t);
    const a=make();
    let calls=0;
    const authorizeAttempt=async id=>({...await opts.authorizeAttempt(id),active:++calls<6});
    const result=await runWorkspaceProcess(a,{...opts,authorizeAttempt,executable:process.execPath,args:['-e','setInterval(()=>{},1000)'],heartbeatMs:100,timeoutMs:10000});
    assert.equal(result.status,'authority-lost');
    assert.equal(fs.existsSync(workspacePaths(a,env).checkout),true);
});


test('unresolved launch journal prevents a second process after runner crash',async t=>{
    const {env,make,opts}=await fixture(t);
    const a=make();
    await provisionWorkspace(a,opts);
    beginProcessRecord(a,env);
    await assert.rejects(runWorkspaceProcess(a,{...opts,executable:process.execPath,args:['-e','process.exit(0)']}),/termination is unverified/);
    assert.equal(readProcessRecord(a,env).state,'launching');
});

test('runner checkpoints a completed child without falsely completing the task',async t=>{
    const {env,make,opts}=await fixture(t);
    const identity=make();
    const calls=[];
    const session={projectId:identity.projectId,claim:async()=>({claimed:true,identity,task:{id:identity.taskId}}),
        authorizeAttempt:opts.authorizeAttempt,pause:async handoff=>{calls.push(handoff);}};
    const result=await runWorkerOnce({session,projectId:identity.projectId,env,fetchCommit:opts.fetchCommit,
        executor:async({workspace})=>{fs.writeFileSync(path.join(workspace.cwd,'retained.txt'),'retain');return {status:'exited'};}});
    assert.equal(result.status,'paused-for-review');
    assert.equal(result.checkpoint.dirty,true);
    assert.equal(calls.length,1);
    assert.equal(fs.existsSync(path.join(workspacePaths(identity,env).dir,'checkpoints',result.checkpoint.checkpointId+'.json')),true);
    assert.equal(fs.readFileSync(path.join(workspacePaths(identity,env).checkout,'retained.txt'),'utf8'),'retain');
});

test('the opt-in native provider launches a task, submits its managed checkpoint and then completes it', async t => {
    const { env, make, opts } = await fixture(t);
    const identity = make();
    const dependencySnapshot = { baseSha: identity.baseSha, signature: 'a'.repeat(64), inputs: [] };
    const artifactId = 'b'.repeat(24), candidateId = 'c'.repeat(24), calls = [];
    let recordedHead;
    const outcome = { summary: 'Implemented the task', verification: 'Native fixture passed' };
    const provider = nativeProvider({ executable: process.execPath, publishManagedArtifacts: true,
        args: ['-e', "require('fs').copyFileSync('task.txt','result.txt')"],
        prepare: ({ workspace, task }) => fs.writeFileSync(path.join(workspace.cwd, 'task.txt'), task.title),
        readResult: ({ workspace }) => {
            assert.equal(fs.readFileSync(path.join(workspace.cwd, 'result.txt'), 'utf8'), 'Implement fixture');
            fs.unlinkSync(path.join(workspace.cwd, 'task.txt'));
            git(workspace.cwd, 'add', 'result.txt');
            git(workspace.cwd, 'commit', '-m', 'Complete fixture');
            return { outcome, artifact: { handover: { summary: outcome.summary } } };
        },
    });
    const session = { projectId,
        claim: async () => ({ claimed: true, identity, dependencySnapshot, task: { title: 'Implement fixture' } }),
        authorizeAttempt: async attempt => ({ ...await opts.authorizeAttempt(attempt), repositoryId: '123', dependencySnapshot }),
        recordArtifact: async artifact => {
            calls.push('record');
            recordedHead = artifact.headSha;
            assert.deepEqual(artifact.inputArtifactIds, []);
            return { ...identity, ...artifact, repositoryId: '123', artifactId,
                branch: `introsio/checkpoints/${identity.attemptId}/${artifactId}` };
        },
        verifyArtifact: async id => {
            calls.push('verify and submit');
            assert.equal(id, artifactId);
            return { state: 'verified', artifactId, headSha: recordedHead, integration: { candidateId, state: 'building' } };
        },
        complete: async result => { calls.push('complete'); assert.deepEqual(result.outcome, outcome); },
    };
    const result = await runWorkerOnce({ session, projectId, env, fetchCommit: opts.fetchCommit, executor: provider.execute });
    assert.deepEqual(calls, ['record', 'verify and submit', 'complete']);
    assert.equal(result.status, 'completed');
});

for (const uncertain of ['provider', 'journal']) test(`confirmed completion cannot bypass ${uncertain} termination review`,async t=>{
    const {env,make,opts}=await fixture(t);
    const identity=make();
    let claims=0,waits=0;
    const session={projectId,wait:async()=>{waits++;return {reason:'ready',cursor:1};},
        claim:async()=>{claims++;return {claimed:true,identity,task:{id:identity.taskId}};},
        authorizeAttempt:opts.authorizeAttempt,complete:async()=>({task:{id:identity.taskId,completed:true}})};
    const result=await runWorkerLoop({session,projectId,env,fetchCommit:opts.fetchCommit,capabilities:{launch:true},
        executor:async({completeTask})=>{
            await completeTask({outcome:{summary:'done'}});
            if(uncertain==='journal')beginProcessRecord(identity,env);
            return {status:uncertain==='provider'?'termination-unconfirmed':'exited'};
        }});
    assert.equal(result.status,'review-required');
    assert.equal(claims,1);assert.equal(waits,1);
    assert.ok(fs.existsSync(workspacePaths(identity,env).checkout));
});

for (const allowed of [false,true]) test(`checkpoint publication obeys the policy guard (${allowed})`,async t=>{
    const {env,make,opts}=await fixture(t);
    const identity=make(),workspace=await provisionWorkspace(identity,opts);
    const folder=path.join(workspace.cwd,'.github');fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder,'gate.txt'),'changed trusted source');
    git(workspace.cwd,'add','.');git(workspace.cwd,'commit','-m','change gate');
    const headSha=git(workspace.cwd,'rev-parse','HEAD'),artifactId='333333333333333333333333';
    const session={authorizeAttempt:async identity=>({...await opts.authorizeAttempt(identity),repositoryId:'123'}),
        recordArtifact:async()=>({...identity,headSha,repositoryId:'123',artifactId,branch:`introsio/checkpoints/${identity.attemptId}/${artifactId}`}),
        verifyArtifact:async()=>({state:'missing',publicationGuard:{allowed,protectedPaths:['.github/']}})};
    await assert.rejects(captureWorkspaceArtifact({identity,session,publish:true,env}),allowed?/trusted verification sources/:/blocks checkpoint publication/);
    if (allowed) {
        const authorize = session.authorizeAttempt;
        session.verifyArtifact = async () => ({ state: 'missing', publicationGuard: { allowed: true, protectedPaths: [] } });
        session.authorizeAttempt = async (attempt, options) => {
            if (options?.publication) throw new Error('Project paused after preflight.');
            return authorize(attempt);
        };
        await assert.rejects(captureWorkspaceArtifact({ identity, session, publish: true, env }), /Project paused after preflight/);
    }
    assert.equal(git(workspace.cwd,'rev-parse','HEAD'),headSha);
});
