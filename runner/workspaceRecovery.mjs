// Read-only recovery: server unavailability is never interpreted as permission
// to release an attempt, kill a PID, adopt a checkout or discard local work.
import { listWorkspaces } from './workspaceManager.mjs';
import { attemptIdentity } from './workspaceJournal.mjs';
import { readProcessRecord,unresolvedProcess } from './processJournal.mjs';

export function classifyAuthority(record, packet, now = Date.now()) {
    if (!packet || typeof packet !== 'object') return 'unknown';
    let expected, actual;
    try { expected = attemptIdentity(record); actual = attemptIdentity(packet); } catch { return 'unknown'; }
    if (expected.projectId !== actual.projectId || expected.taskId !== actual.taskId) return 'unknown';
    if (expected.attemptId !== actual.attemptId || expected.fence !== actual.fence ||
        expected.generation !== actual.generation || expected.baseSha !== actual.baseSha) return 'superseded';
    if (typeof packet.repository !== 'string' || packet.repository.toLowerCase() !== record.repository) return 'unknown';
    if (packet.active === false) return 'inactive';
    const expires = Date.parse(packet.expiresAt);
    if (packet.active !== true || !Number.isFinite(expires)) return 'unknown';
    return expires <= now ? 'expired' : 'active';
}

export function recoveryDecision(workspace, authority) {
    if (workspace.state === 'orphaned' || workspace.state === 'quarantined' ||
        workspace.state === 'missing' || workspace.exists === false) return 'inspect-manually';
    if (workspace.state !== 'ready') return 'inspect-interrupted';
    if (authority === 'active') return 'retain-active';
    if (authority === 'unknown') return 'retain-unverified';
    // Even a clean status does not include ignored files, and an upstream
    // branch is not proof that all local commits have reached the server.
    return 'retain-for-review';
}

export async function reconcileWorkspaces({ env = process.env, lookupAttempt, now = Date.now(), workspaces = listWorkspaces } = {}) {
    const result = [];
    for (const workspace of workspaces(env)) {
        let authority = 'unknown';
        if (workspace.state === 'ready' && typeof lookupAttempt === 'function') {
            try { authority = classifyAuthority(workspace, await lookupAttempt(attemptIdentity(workspace)), now); }
            catch { /* offline, denied, invalid response: retain everything */ }
        }
        let processState=null;
        let processUnresolved=false;
        if(workspace.state==='ready') {
            try { const record=readProcessRecord(workspace,env);processState=record?.state??null;processUnresolved=unresolvedProcess(record); }
            catch { processState='unverified';processUnresolved=true; }
        }
        result.push({
            projectId: workspace.projectId, taskId: workspace.taskId, attemptId: workspace.attemptId,
            state: workspace.state, authority, processState, decision: processUnresolved?'inspect-process-manually':recoveryDecision(workspace, authority),
            dirty: workspace.dirty ?? null, unpushed: workspace.unpushed ?? null,
            cwd: workspace.cwd ?? null,
        });
    }
    return result;
}
