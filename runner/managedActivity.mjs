import path from 'node:path';
import { listJournals, workspacePaths, readJournal, saveJournal } from './workspaceJournal.mjs';
import { inspectWorkspace } from './workspaceManager.mjs';
import { registerRunner } from './agentRegistry.mjs';
import { acquireLock } from '../lib/lock.mjs';
import { activityClient, watchActivity } from './activityCollector.mjs';

// Activity observes an already provisioned attempt. It grants no execution authority.
export async function managedActivityStore(attemptId, env = process.env) {
    const record = listJournals(env).find(row => row.attemptId === attemptId);
    if (!record || record.state !== 'ready') throw new Error('Unknown ready workspace attempt.');
    const paths = workspacePaths(record, env);
    const runner = await registerRunner(env);
    const verify = () => {
        const observed = inspectWorkspace(record, env);
        if (observed.state !== 'ready' || !observed.exists) throw new Error('Workspace identity changed. Preserve it for recovery.');
    };
    const workspaceStore = {
        verify,
        read() {
            verify();
            return { runnerId: runner.runnerId, repositories: [], workspaces: [{ ...readJournal(paths.file), directory: paths.checkout }] };
        },
        async update(work) {
            const release = await acquireLock(path.join(paths.dir, 'journal'), { staleMs: Infinity, waitMs: 30000 });
            if (!release.acquired) throw new Error('Workspace journal is busy.');
            try {
                verify();
                const latest = readJournal(paths.file);
                work(latest);
                saveJournal(paths.file, latest);
            } finally { release(); }
        },
    };
    return { workspaceStore, paths };
}

export async function watchManagedActivity(attemptId, flags = {}, env = process.env) {
    const { workspaceStore, paths } = await managedActivityStore(attemptId, env);
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
        return await watchActivity(paths.dir, attemptId, {
            workspaceStore,
            client: activityClient({ baseUrl: flags.api }),
            provider: flags.provider ?? 'manual',
            signal: controller.signal,
            once: Boolean(flags.once),
            newSession: Boolean(flags['new-session']),
            onError: error => process.stderr.write(`${error.message}\n`),
        });
    } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
    }
}
