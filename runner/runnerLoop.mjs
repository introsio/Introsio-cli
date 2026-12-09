import { setTimeout as delay } from 'node:timers/promises';
import { runWorkerOnce } from './runnerController.mjs';

const AUTH_ERRORS = new Set(['RUNNER_UNAUTHENTICATED', 'WORKER_SESSION_EXPIRED', 'WORKER_SCOPE_MISMATCH']);

/** The host waits and retries. The executor runs only after the server grants an exact attempt. */
export async function runWorkerLoop({ session, projectId, capabilities, executor, signal, env = process.env,
    fetchCommit, taskId, maxIdleMs = taskId ? 3600000 : 300000, maxRetries = 8, resumeTaskId,
    runOnce = runWorkerOnce, sleep = delay, random = Math.random, onState = () => {} } = {}) {
    if (!session || session.projectId !== projectId || typeof session.wait !== 'function' || typeof executor !== 'function' ||
        (taskId !== undefined && (typeof taskId !== 'string' || !/^[a-f0-9]{24}$/.test(taskId) || (resumeTaskId && resumeTaskId !== taskId))) ||
        !Number.isSafeInteger(maxIdleMs) || maxIdleMs < 1 || maxIdleMs > 3600000 ||
        !Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 20) throw new Error('Invalid trusted runner loop configuration.');
    if (!capabilities?.launch || (resumeTaskId && !capabilities.resume)) {
        const state = { status: 'manual_action_required', message: 'Start or resume this agent in its application and use the verified workspace.' };
        await onState(state);
        return state;
    }
    let cursor = 0;
    let failures = 0;
    let idleSince = Date.now();
    let resume = resumeTaskId;
    let reviewedVersion;
    for (;;) {
        if (signal?.aborted) return { status: 'cancelled', cursor };
        if (Date.now() - idleSince >= maxIdleMs) return { status: 'idle_timeout', cursor };
        let claiming = false;
        try {
            await onState({ status: 'idle', cursor });
            if (signal?.aborted) return { status: 'cancelled', cursor };
            const wake = resume ? { reason: 'ready', cursor } : await session.wait(cursor, {
                signal, timeoutSeconds: Math.min(20, Math.max(1, Math.ceil((maxIdleMs - (Date.now() - idleSince)) / 1000))),
                ...(taskId && { taskId }),
            });
            if (signal?.aborted || wake.reason === 'cancelled') return { status: 'cancelled', cursor };
            const progress = wake.inputProgress;
            if (taskId && !resume) {
                if ((progress && (progress.taskId !== taskId || typeof progress.version !== 'string' ||
                    !Array.isArray(progress.integrated) || !Array.isArray(progress.pendingTaskIds))) ||
                    (wake.reason === 'ready' && (!progress || progress.pendingTaskIds.length))) {
                    throw new Error('Invalid prerequisite status for the watched task.');
                }
                if (progress && progress.version !== reviewedVersion && (progress.integrated.length || reviewedVersion)) {
                    await onState({ status: 'inputs_updated', cursor: wake.cursor, inputProgress: progress });
                    reviewedVersion = progress.version;
                    idleSince = Date.now();
                }
            }
            cursor = Math.max(cursor, wake.cursor);
            failures = 0;
            if (wake.reason === 'done') return { status: 'done', cursor };
            if (wake.actionRequired || ['manual_action_required', 'busy'].includes(wake.reason)) return { status: wake.reason, cursor };
            if (wake.reason !== 'ready') continue;
            await onState({ status: 'claiming', cursor });
            if (signal?.aborted) return { status: 'cancelled', cursor };
            claiming = true;
            const result = await runOnce({ session, projectId, executor, signal, env, fetchCommit,
                ...(resume ? { claimOptions: { taskId: resume, resume: true } } : taskId ? { claimOptions: { taskId } } : {}) });
            resume = null;
            claiming = false;
            if (result.status === 'completed') { idleSince = Date.now(); await onState(result); continue; }
            if (result.status !== 'idle') { await onState(result); return result; }
            await sleep(250 + Math.floor(random() * 500), undefined, { signal });
        } catch (error) {
            if (signal?.aborted) return { status: 'cancelled', cursor };
            if (AUTH_ERRORS.has(error.code)) return { status: 'auth', cursor };
            if (claiming) return { status: 'review_required', cursor, reason: error.code ?? 'UNRESOLVED_ATTEMPT' };
            if (['DEPENDENCY_REVALIDATION_REQUIRED', 'STALE_ATTEMPT', 'INTEGRATION_UNAVAILABLE'].includes(error.code)) {
                return { status: 'review_required', cursor, reason: error.code };
            }
            failures++;
            if (failures > maxRetries) return { status: 'offline', cursor, reason: error.code ?? 'RUNNER_UNAVAILABLE' };
            const retryMs = Math.min(30000, 500 * 2 ** (failures - 1));
            await onState({ status: 'retrying', cursor, attempt: failures });
            try { await sleep(retryMs * (0.5 + random() * 0.5), undefined, { signal }); }
            catch { if (signal?.aborted) return { status: 'cancelled', cursor }; throw error; }
        }
    }
}
