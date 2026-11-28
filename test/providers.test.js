import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverProviders,manualProvider } from '../runner/providers/index.mjs';
test('provider discovery is read-only and never advertises unverified headless launch',()=>{
    const providers=discoverProviders({PATH:''});
    assert.equal(providers.length,7);
    for(const p of providers){assert.equal(p.installed,false);assert.equal(p.mode,'manual');assert.equal(p.capabilities.launch,false);}
    assert.throws(()=>manualProvider('arbitrary-command'),/Unknown/);
});
test('manual stop never claims to have stopped a process; launch requires authorization',async()=>{
    const p=manualProvider('codex');
    assert.equal(p.stop().stopped,false);
    const packet={projectId:'0123456789abcdef01234567',taskId:'111111111111111111111111',attemptId:'12345678-1234-4123-8123-123456789abc',baseSha:'a'.repeat(40),fence:1,generation:0};
    await assert.rejects(p.launch(packet,{}),/authorization/);
    await assert.rejects(p.resume(packet,{}),/authorization/);
});
