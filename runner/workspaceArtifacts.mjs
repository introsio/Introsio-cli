import { spawnSync } from 'node:child_process';
import { verifyProjectLink } from './projectLinks.mjs';
import { inspectWorkspace } from './workspaceManager.mjs';
import { workspacePaths } from './workspaceJournal.mjs';

const SHA = /^[a-f0-9]{40}$/;
const ID = /^[a-f0-9]{24}$/;
const BRANCH = /^introsio\/checkpoints\/[a-f0-9-]{36}\/[a-f0-9]{24}$/;

function git(directory, args, timeout) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    return spawnSync('git', [
        '--no-replace-objects',
        '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.ssh.allow=always',
        ...args,
    ], {
        cwd: directory, env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' }, shell: false,
        windowsHide: true, encoding: 'utf8', timeout, maxBuffer: 1024 * 1024,
    });
}

function pushCheckpoint(directory, headSha, branch) {
    if (!SHA.test(headSha) || !BRANCH.test(branch)) throw new Error('Invalid checkpoint ref.');
    const ref = 'refs/heads/' + branch;
    // Empty expected value is a Git compare-and-swap against a nonexistent ref.
    // The configured credential helper handles authentication outside the model.
    return git(directory, [
        '-c', 'push.followTags=false', 'push', '--porcelain', '--recurse-submodules=no',
        '--force-with-lease=' + ref + ':', 'origin', headSha + ':' + ref,
    ], 90000).status === 0;
}

function verifyOwnedCommits(directory, baseSha, headSha) {
    if (!SHA.test(baseSha) || !SHA.test(headSha)) throw new Error('A full GitHub commit SHA is required.');
    // Explicitly separate revisions from paths. Git for Windows can otherwise
    // stat the range as a filename inside a deeply nested managed worktree.
    const result = git(directory, ['rev-list', '--parents', '--topo-order', '--reverse',
        '--max-count=101', headSha, '^' + baseSha, '--'], 15000);
    const lines = result.stdout?.trim().split(/\r?\n/) ?? [];
    if (result.status !== 0) throw new Error('Checkpoint history could not be read.');
    if (lines.length > 100) throw new Error('The checkpoint must contain at most 100 owned commits.');
    const known = new Set([baseSha]);
    for (const line of lines) {
        const [commit, ...parents] = line.split(' ');
        if (!SHA.test(commit) || known.has(commit) || !parents.length || parents.length > 16 ||
            !parents.every(parent => known.has(parent))) throw new Error('The checkpoint contains commits outside the pinned attempt history.');
        known.add(commit);
    }
    if (!known.has(headSha) || baseSha === headSha) throw new Error('The checkpoint has no new commits.');
}

export async function captureWorkspaceArtifact({
    identity, session, handover, inputArtifactIds = [], supersedes, publish = false, env = process.env,
}) {
    const authority = await session.authorizeAttempt(identity);
    const state = inspectWorkspace(identity, env);
    if (state.state !== 'ready' || !state.exists || !SHA.test(state.head) || state.head === identity.baseSha) {
        throw new Error('Commit the owned changes in the ready attempt workspace first.');
    }
    const { head: headSha } = state;
    const directory = workspacePaths(identity, env).checkout;
    verifyOwnedCommits(directory, authority.baseSha, headSha);
    const link = verifyProjectLink(identity.projectId, env);
    if (link.repository !== authority.repository) throw new Error('The local repository link changed.');
    const artifact = await session.recordArtifact({ headSha, handover, inputArtifactIds, ...(supersedes && { supersedes }) });
    const branch = 'introsio/checkpoints/' + identity.attemptId + '/' + artifact?.artifactId;
    if (!ID.test(artifact?.artifactId ?? '') || artifact.branch !== branch || artifact.headSha !== headSha ||
        artifact.baseSha !== authority.baseSha || artifact.attemptId !== identity.attemptId ||
        artifact.repositoryId !== authority.repositoryId) throw new Error('The server returned a different checkpoint identity.');
    if (!publish) return artifact;

    // Retrying after a lost response first checks whether the exact ref is
    // already present. A moved, unprotected or invalid range is left alone.
    const before = await session.verifyArtifact(artifact.artifactId);
    if (before.state !== 'missing') return before;
    if (before.publicationGuard) {
        const guard = before.publicationGuard;
        if (guard.allowed !== true || !Array.isArray(guard.protectedPaths)) throw new Error('The repository verification policy blocks checkpoint publication.');
        const delta = git(directory, ['diff', '--name-only', '--no-renames', '-z', authority.baseSha, headSha, '--'], 15000);
        if (delta.status !== 0 || delta.stdout.split('\0').filter(Boolean).some(file => guard.protectedPaths.some(prefix =>
            file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : prefix + '/')))) {
            throw new Error('Checkpoint changes trusted verification sources; publish only through supervised review.');
        }
    }
    await session.authorizeAttempt(identity, { publication: true });
    const checked = verifyProjectLink(identity.projectId, env);
    if (checked.repository !== link.repository || checked.commonDir !== link.commonDir ||
        inspectWorkspace(identity, env).head !== headSha) throw new Error('Workspace or repository changed before the checkpoint push.');
    const pushed = pushCheckpoint(directory, headSha, branch);
    const after = await session.verifyArtifact(artifact.artifactId);
    return { ...after, pushAcknowledged: pushed };
}
