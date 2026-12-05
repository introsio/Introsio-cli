import assert from 'node:assert/strict';
import { test } from 'node:test';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyAuthority,reconcileWorkspaces } from '../runner/workspaceRecovery.mjs';
import { isolatedEnvironment,reserveLoopbackPort } from '../runner/workspaceResources.mjs';
import { readJournal, saveJournal } from '../runner/workspaceJournal.mjs';
const row={projectId:'0123456789abcdef01234567',taskId:'111111111111111111111111',attemptId:'12345678-1234-4123-8123-123456789abc',baseSha:'a'.repeat(40),fence:2,generation:1,repository:'example/repo',state:'ready',exists:true,dirty:true,unpushed:true,cwd:'fixture'};
const now=Date.now(), packet={...row,active:true,expiresAt:new Date(now+10000).toISOString()};
test('authority classifies only exact verified identities and never treats malformed response as expired',()=>{
    assert.equal(classifyAuthority(row,packet,now),'active');
    assert.equal(classifyAuthority(row,{...packet,fence:3},now),'superseded');
    assert.equal(classifyAuthority(row,{...packet,active:false},now),'inactive');
    assert.equal(classifyAuthority(row,{...packet,expiresAt:new Date(now-1).toISOString()},now),'expired');
    assert.equal(classifyAuthority(row,{...packet,repository:'other/repo'},now),'unknown');
    assert.equal(classifyAuthority(row,{...packet,projectId:'222222222222222222222222'},now),'unknown');
    assert.equal(classifyAuthority(row,{...packet,expiresAt:'bad'},now),'unknown');
});
test('reconciliation preserves dirty work for stale, missing or offline server state',async()=>{
    const workspaces=()=>[row,{...row,state:'orphaned'}];
    const offline=await reconcileWorkspaces({workspaces,now,lookupAttempt:async()=>{throw new Error('offline');}});
    assert.equal(offline[0].decision,'retain-unverified');
    assert.equal(offline[0].dirty,true);
    assert.equal(offline[1].decision,'inspect-manually');
    const stale=await reconcileWorkspaces({workspaces,now,lookupAttempt:async()=>({...packet,generation:2})});
    assert.equal(stale[0].decision,'retain-for-review');
    assert.equal(stale[0].unpushed,true);
    const live=await reconcileWorkspaces({workspaces,now,lookupAttempt:async()=>packet});
    assert.equal(live[0].decision,'retain-active');
});
test('a full disk during journal fsync preserves the last durable attempt', t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'introsio-journal-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'journal.json');
    const prior = { ...row, version: 1, commonDir: directory, createdAt: new Date().toISOString() };
    saveJournal(file, prior);
    const disk = t.mock.method(fs, 'fsyncSync', () => {
        throw Object.assign(new Error('Disposable disk is full'), { code: 'ENOSPC' });
    });
    assert.throws(() => saveJournal(file, { ...prior, state: 'quarantined' }), { code: 'ENOSPC' });
    assert.deepEqual(readJournal(file), prior);
    assert.deepEqual(fs.readdirSync(directory), ['journal.json']);
    disk.mock.restore();
    saveJournal(file, { ...prior, state: 'quarantined' });
    assert.equal(readJournal(file).state, 'quarantined');
});
test('environment allowlist excludes secrets and dangerous process overrides',()=>{
    const resources={home:'home',tmp:'tmp',config:'config',cache:'cache',data:'data',build:'build'};
    const env=isolatedEnvironment({PATH:'trusted',HOME:'real-home',API_KEY:'secret',GITHUB_TOKEN:'secret',GIT_DIR:'evil',NODE_OPTIONS:'--require evil',HTTP_PROXY:'secret',INTROSIO_BUILD_DIR:'evil'},resources);
    assert.equal(env.PATH,'trusted');assert.equal(env.HOME,'home');assert.equal(env.INTROSIO_BUILD_DIR,'build');
    for(const k of ['API_KEY','GITHUB_TOKEN','GIT_DIR','NODE_OPTIONS','HTTP_PROXY']) assert.equal(env[k],undefined);
});
test('loopback reservations hold unique sockets until explicitly released',async()=>{
    const a=await reserveLoopbackPort(),b=await reserveLoopbackPort();
    try{
        assert.notEqual(a.port,b.port);
        const socket=net.createServer();
        await assert.rejects(new Promise((resolve,reject)=>{socket.once('error',reject);socket.listen({host:'127.0.0.1',port:a.port,exclusive:true},resolve);}),{code:'EADDRINUSE'});
    }finally{await a.release();await a.release();await b.release();}
});
