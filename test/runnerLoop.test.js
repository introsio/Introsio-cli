import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWorkerLoop } from '../runner/runnerLoop.mjs';
import { keepAttemptAlive } from '../runner/runnerController.mjs';
import { once } from 'node:events';

const projectId = 'a'.repeat(24);
const capabilities = { launch: true, resume: true };

test('the host renews a held lease and signals loss when its fence is refused', { timeout: 10000 }, async () => {
    const identity = { taskId: '1'.repeat(24) };
    let renewals = 0;
    const lease = keepAttemptAlive({ async renewAttempt(received) {
        assert.equal(received, identity);
        if (++renewals === 2) throw Object.assign(new Error('Fenced'), { code: 'STALE_ATTEMPT' });
        return { expiresAt: new Date(Date.now() + 1500).toISOString() };
    } }, { identity, leaseExpiresAt: new Date(Date.now() + 1500).toISOString() });
    try {
        assert.equal(lease.signal.aborted, false);
        await once(lease.signal, 'abort');
        assert.equal(renewals, 2);
        assert.equal(lease.signal.aborted, true);
        assert.equal(lease.lost, 'STALE_ATTEMPT');
    } finally { lease.stop(); }
});
const executor = async () => {};

test('idle polling and duplicate wake signals never invoke the executor without a successful claim', async () => {
    const answers = [{ reason: 'blocked', cursor: 0 }, { reason: 'all_claimed', cursor: 0 },
        { reason: 'ready', cursor: 1 }, { reason: 'ready', cursor: 1 }, { reason: 'done', cursor: 1 }];
    let executions = 0;
    let claims = 0;
    const session = { projectId, wait: async () => answers.shift() };
    const result = await runWorkerLoop({ session, projectId, capabilities, executor: async () => { executions++; },
        sleep: async () => {}, runOnce: async ({ executor }) => {
            claims++;
            if (claims > 1) return { status: 'idle', reason: 'all_claimed' };
            await executor();
            return { status: 'completed' };
        } });
    assert.equal(result.status, 'done');
    assert.equal(executions, 1);
});

test('healthy active work receives no readiness polling until the executor finishes', async () => {
    let waits = 0;
    let executing = false;
    const session = { projectId, wait: async () => {
        assert.equal(executing, false);
        return ++waits === 1 ? { reason: 'ready', cursor: 1 } : { reason: 'done', cursor: 1 };
    } };
    const result = await runWorkerLoop({ session, projectId, capabilities, executor,
        runOnce: async () => {
            executing = true;
            await new Promise(resolve => setTimeout(resolve, 10));
            assert.equal(waits, 1);
            executing = false;
            return { status: 'completed' };
        } });
    assert.equal(result.status, 'done');
});

test('a named task can review each integrated input and claims only when all inputs are ready', async () => {
    const taskId = 'c'.repeat(24);
    const partial = { taskId, version: 'only-a', integrated: [{ artifactId: 'a' }], pendingTaskIds: ['b'] };
    const full = { taskId, version: 'a-and-b', integrated: [{ artifactId: 'a' }, { artifactId: 'b' }], pendingTaskIds: [] };
    const answers = [
        { reason: 'inputs_updated', cursor: 1, inputProgress: partial },
        { reason: 'blocked', cursor: 1, inputProgress: partial },
        { reason: 'ready', cursor: 2, inputProgress: full },
        { reason: 'done', cursor: 2, inputProgress: full },
    ];
    const events = [];
    const cursors = [];
    const session = { projectId, wait: async (cursor, options) => {
        cursors.push(cursor);
        assert.equal(options.taskId, taskId);
        return answers.shift();
    } };
    const outcome = await runWorkerLoop({ session, projectId, taskId, capabilities, executor,
        onState: async event => { if (event.status === 'inputs_updated') events.push(event.inputProgress.version); },
        runOnce: async ({ claimOptions }) => {
            assert.deepEqual(claimOptions, { taskId });
            events.push('claim');
            return { status: 'completed' };
        } });
    assert.equal(outcome.status, 'done');
    assert.deepEqual(events, ['only-a', 'a-and-b', 'claim']);
    assert.deepEqual(cursors, [0, 1, 1, 2]);
});

test('manual adapters surface an action without claiming or invoking a model', async () => {
    const session = { projectId, wait: () => assert.fail('manual adapter waited') };
    const result = await runWorkerLoop({ session, projectId, capabilities: { launch: false }, executor: () => assert.fail('manual executor ran') });
    assert.equal(result.status, 'manual_action_required');
});

test('transient failures use bounded jitter and authentication failure stops the loop', async () => {
    const delays = [];
    let waits = 0;
    const session = { projectId, wait: async () => {
        if (++waits < 3) throw new Error('offline');
        return { reason: 'done', cursor: 0 };
    } };
    assert.equal((await runWorkerLoop({ session, projectId, capabilities, executor, random: () => 0,
        sleep: async ms => delays.push(ms) })).status, 'done');
    assert.deepEqual(delays, [250, 500]);
    session.wait = async () => { throw Object.assign(new Error('revoked'), { code: 'WORKER_SESSION_EXPIRED' }); };
    assert.equal((await runWorkerLoop({ session, projectId, capabilities, executor })).status, 'auth');
    session.wait = async () => { throw new Error('offline'); };
    assert.equal((await runWorkerLoop({ session, projectId, capabilities, executor, maxRetries: 1,
        sleep: async () => {} })).status, 'offline');
});

test('cancellation, idle timeout and unresolved attempts end without another launch', async () => {
    const controller = new AbortController();
    const session = { projectId, wait: async (_cursor, { signal }) => {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return { reason: 'cancelled', cursor: 0 };
    } };
    const running = runWorkerLoop({ session, projectId, capabilities, executor, signal: controller.signal });
    controller.abort();
    assert.equal((await running).status, 'cancelled');
    session.wait = async () => { await new Promise(resolve => setTimeout(resolve, 5)); return { reason: 'blocked', cursor: 0 }; };
    assert.equal((await runWorkerLoop({ session, projectId, capabilities, executor, maxIdleMs: 1 })).status, 'idle_timeout');
    session.wait = async () => ({ reason: 'ready', cursor: 1 });
    const result = await runWorkerLoop({ session, projectId, capabilities, executor,
        runOnce: async () => { throw new Error('A claimed workspace needs recovery'); } });
    assert.equal(result.status, 'review_required');
});
