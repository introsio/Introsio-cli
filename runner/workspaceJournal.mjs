// Durable local attempt journal. Never stores session credentials or claim packets.
import fs from 'node:fs';
import path from 'node:path';
import { introsioDir } from '../lib/paths.mjs';
import { writeJson } from '../lib/jsonFile.mjs';

const ID = /^[a-f0-9]{24}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const STATES = new Set(['provisioning', 'ready', 'quarantined']);
export function attemptIdentity(value) {
    const { projectId, taskId, attemptId, baseSha, fence, generation } = value ?? {};
    if (![projectId,taskId,attemptId,baseSha].every(v=>typeof v==='string') ||
        !ID.test(projectId) || !ID.test(taskId) || !UUID.test(attemptId) ||
        !SHA.test(baseSha) || !Number.isSafeInteger(fence) || fence < 1 ||
        !Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid attempt identity or pinned commit.');
    return { projectId, taskId, attemptId, baseSha, fence, generation };
}
export function privateDir(dir, create = false) {
    let stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat && create) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        stat = fs.lstatSync(dir);
    }
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('Unsafe runner directory; no changes made.');
    return true;
}
function stateRoot(env, create) {
    const home = path.resolve(introsioDir(env));
    if (create) fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(home, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Runner home is redirected.');
    const runner = path.join(home, 'runner');
    if (!privateDir(runner, create)) return null;
    const ws = path.join(runner, 'workspaces');
    return privateDir(ws, create) ? ws : null;
}
export function workspacePaths(identity, env = process.env, create = false) {
    const { projectId, taskId, attemptId } = attemptIdentity(identity);
    const root = stateRoot(env, create);
    if (!root) return null;
    const project = path.join(root, projectId);
    if (!privateDir(project, create)) return null;
    const task = path.join(project, taskId);
    if (!privateDir(task, create)) return null;
    const attempt = path.join(task, attemptId);
    if (!privateDir(attempt, create)) return null;
    return { dir: attempt, file: path.join(attempt, 'journal.json'), checkout: path.join(attempt, 'checkout') };
}
export function readJournal(file) {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!st) return null;
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 ||
        (process.platform !== 'win32' && (st.mode & 0o077))) throw new Error('Unsafe workspace journal.');
    let row;
    try { row = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('Corrupt workspace journal; preserve for recovery.'); }
    attemptIdentity(row);
    if (row.version !== 1 || !STATES.has(row.state) || typeof row.repository !== 'string' ||
        !path.isAbsolute(row.commonDir ?? '') || !Number.isFinite(Date.parse(row.createdAt))) throw new Error('Unsupported workspace journal.');
    return row;
}
export function saveJournal(file, record) {
    attemptIdentity(record);
    if (!STATES.has(record.state)) throw new Error('Invalid journal state.');
    // Read existing file first to reject redirects/corrupt state.
    readJournal(file);
    writeJson(file, record, { mode: 0o600, durable: true });
}
export function listJournals(env = process.env) {
    const root = stateRoot(env, false);
    if (!root) return [];
    const records = [];
    for (const projectId of fs.readdirSync(root).filter(v => ID.test(v))) {
        const p = path.join(root, projectId); privateDir(p);
        for (const taskId of fs.readdirSync(p).filter(v => ID.test(v))) {
            const t = path.join(p, taskId); privateDir(t);
            for (const attemptId of fs.readdirSync(t).filter(v => UUID.test(v))) {
                const a = path.join(t, attemptId); privateDir(a);
                const file = path.join(a, 'journal.json');
                const record = readJournal(file);
                if (!record) { records.push({ projectId, taskId, attemptId, state: 'orphaned' }); continue; }
                if (record.projectId !== projectId || record.taskId !== taskId || record.attemptId !== attemptId) throw new Error('Journal path identity mismatch.');
                records.push(record);
            }
        }
    }
    return records;
}
