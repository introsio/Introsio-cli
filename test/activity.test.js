import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { provisionWorkspace } from '../runner/workspaceManager.mjs';
import { linkProject } from '../runner/projectLinks.mjs';
import { managedActivityStore } from '../runner/managedActivity.mjs';
import { captureWorkspaceArtifact } from '../runner/workspaceArtifacts.mjs';
import { readJournal, workspacePaths } from '../runner/workspaceJournal.mjs';
const git = (cwd, args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trimEnd();
};
import { parseStatus, collectSnapshot, snapshotFingerprint, watchActivity as collectActivity, activityClient, activityPath } from '../runner/activityCollector.mjs';

const temporary = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'introsio-activity-')));
const root = path.join(temporary, 'runner');
const repository = path.join(temporary, 'repository');
const remote = path.join(temporary, 'remote.git');
let count = 0;
const check = async (name, work) => { await work(); count += 1; console.log(`  ok ${name}`); };
try {
  fs.mkdirSync(repository);
  git(repository, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repository, 'tracked.txt'), 'original\n');
  fs.writeFileSync(path.join(repository, 'binary.bin'), Buffer.from([0, 1, 2]));
  git(repository, ['add', '.']);
  git(repository, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'initial']);
  git(repository, ['remote', 'add', 'origin', 'https://github.com/example/repo.git']);
  const env = { ...process.env, INTROSIO_HOME: root };
  const packet = { projectId: '111111111111111111111111', taskId: '222222222222222222222222', attemptId: randomUUID(), baseSha: git(repository, ['rev-parse', 'HEAD']), generation: 0, fence: 1 };
  await linkProject({ id: packet.projectId, root: repository, repository: 'example/repo' }, env);
  const workspace = await provisionWorkspace(packet, { env, fetchCommit: async () => {}, authorizeAttempt: async identity => ({ ...identity, repository: 'example/repo', active: true, expiresAt: new Date(Date.now() + 60000).toISOString() }) });
  workspace.directory = workspace.cwd;
  const paths = workspacePaths(packet, env);
  const readState = () => ({ workspaces: [readJournal(paths.file)] });
  const watchActivity = async (_root, attemptId, options) => {
    const { workspaceStore } = await managedActivityStore(attemptId, env);
    return collectActivity(paths.dir, attemptId, { ...options, workspaceStore });
  };
  await check('real Git observes staged renames, unstaged binary changes and untracked files', async () => {
    git(workspace.directory, ['mv', 'tracked.txt', 'renamed file.txt']);
    fs.writeFileSync(path.join(workspace.directory, 'binary.bin'), Buffer.from([0, 3, 4]));
    fs.writeFileSync(path.join(workspace.directory, 'new.txt'), 'manual edit');
    fs.writeFileSync(path.join(workspace.directory, '.env.local'), 'do not report');
    const priorGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(temporary, 'foreign.git');
    let result;
    try { result = collectSnapshot(workspace.directory); }
    finally {
      if (priorGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = priorGitDir;
    }
    assert.equal(result.head, packet.baseSha);
    assert.ok(result.files.some((file) => file.path === 'renamed file.txt' && file.previousPath === 'tracked.txt' && file.index === 'R'));
    assert.ok(result.files.some((file) => file.path === 'binary.bin' && file.worktree === 'M'));
    assert.ok(result.files.some((file) => file.path === 'new.txt' && file.index === '?'));
    assert.ok(!result.files.some((file) => file.path === '.env.local'));
  });
  await check('NUL-delimited records preserve path spaces and classify symlink, submodule and conflicts', async () => {
    const hash = 'a'.repeat(40);
    const result = parseStatus(`1 .M N... 120000 120000 120000 ${hash} ${hash} link name\0` +
      `1 .M S.M. 160000 160000 160000 ${hash} ${hash} module\0` +
      `u UU N... 100644 100644 100644 100644 ${hash} ${hash} ${hash} conflict.txt\0`);
    assert.deepEqual(result.files.map((file) => file.kind), ['symlink', 'submodule', 'conflict']);
    assert.equal(result.files[0].path, 'link name');
    assert.equal(parseStatus('? a.txt\0? b.txt\0', 1).complete, false);
    for (const value of ['/absolute/path', '../escape', '.env', 'src/private.key', 'secrets/token.json', 'dist/bundle.js', 'node_modules/a/index.js']) assert.equal(activityPath(value), null);
  });
  await check('periodic stat metadata detects missed saves without reading file contents', async () => {
    const first = collectSnapshot(workspace.directory);
    const before = snapshotFingerprint(workspace.directory, first);
    fs.writeFileSync(path.join(workspace.directory, 'new.txt'), 'a longer edit while still untracked');
    const second = collectSnapshot(workspace.directory);
    assert.deepEqual(first, second);
    assert.notEqual(before, snapshotFingerprint(workspace.directory, second));
  });
  let failOnce = true;
  let registrations = 0;
  const sent = [];
  const client = async (_method, route, body) => {
    if (route.endsWith('/sessions')) return { sessionId: `session${++registrations}`, token: 'test-credential' };
    if (route.endsWith('/observations')) {
      sent.push(structuredClone(body));
      if (failOnce) { failOnce = false; throw new Error('Lost acknowledgement'); }
      return { sequence: body.sequence, acknowledged: body.sequence };
    }
    return { active: true };
  };
  await check('lost responses persist pending snapshots and replay exactly once across restarts', async () => {
    await assert.rejects(watchActivity(root, packet.attemptId, { client, once: true }));
    assert.equal(readState(root).workspaces[0].telemetry.pending.sequence, 1);
    fs.writeFileSync(path.join(workspace.directory, 'new.txt'), 'changed while offline');
    await watchActivity(root, packet.attemptId, { client, once: true });
    assert.deepEqual(sent[0], sent[1]);
    assert.equal(readState(root).workspaces[0].telemetry.pending, null);
    await watchActivity(root, packet.attemptId, { client, once: true });
    assert.equal(sent.at(-1).sequence, 2);
  });
  await check('transport restricts credentials to HTTPS or loopback and follows no redirects', async () => {
    assert.throws(() => activityClient({ baseUrl: 'http://remote.example/api/v1' }));
    assert.throws(() => activityClient({ baseUrl: 'https://user:pass@example.com' }));
    let options;
    const transport = activityClient({ baseUrl: 'http://127.0.0.1:8080/api/v1', accessToken: async () => 'account-token', fetcher: async (_url, input) => { options = input; return { ok: true, json: async () => ({ data: { active: true } }) }; } });
    await transport('POST', '/projects/project1/sessions', {}, 'runner-token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer account-token');
    assert.equal(options.headers['X-Agent-Session'], 'runner-token');
  });
  await check('a reset heartbeat retries once on a fresh connection without duplicating other writes', async () => {
    const requests = [];
    const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('Reset'), { code: 'ECONNRESET' }) });
    const transport = activityClient({ accessToken: () => 'test-access', fetcher: async (_url, options) => {
      requests.push(options);
      if (options.headers.Connection !== 'close') throw reset;
      return { ok: true, json: async () => ({ data: { active: true } }) };
    } });
    assert.deepEqual(await transport('POST', '/projects/project/session/heartbeat', null, 'test-session'), { active: true });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].signal, requests[1].signal);
    await assert.rejects(transport('POST', '/projects/project/sessions', {}, 'test-session'), reset);
    assert.equal(requests.length, 3);
  });
  await check('explicit session replacement preserves pending metadata and hides credentials from CLI output', async () => {
    const previous = readState(root).workspaces[0].telemetry;
    await watchActivity(root, packet.attemptId, { client, once: true, newSession: true });
    const row = readState(root).workspaces[0];
    assert.notEqual(row.telemetry.sessionId, previous.sessionId);
    assert.equal(row.telemetryHistory[0].sessionId, previous.sessionId);
    assert.equal(row.telemetryHistory[0].token, undefined);
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../cli.mjs', import.meta.url)), 'workspace', 'list'], { encoding: 'utf8', env: { ...process.env, INTROSIO_HOME: root } });
    assert.equal(result.status, 0);
    assert.ok(!result.stdout.includes('test-credential'));
  });
  await check('artifact capture uses committed workspace HEAD and refuses an unprotected publication', async () => {
    const artifactId = 'c'.repeat(24);
    const branch = 'introsio/checkpoints/' + packet.attemptId + '/' + artifactId;
    const records = [];
    const session = {
      authorizeAttempt: async identity => ({ ...identity, repository: 'example/repo', repositoryId: '123' }),
      recordArtifact: async input => {
        records.push(input);
        return { ...input, ...packet, artifactId, repositoryId: '123', branch, state: 'local' };
      },
      verifyArtifact: async id => {
        assert.equal(id, artifactId);
        return { artifactId, state: 'unprotected' };
      },
    };
    const args = { identity: packet, session, handover: { summary: 'Committed change' }, env };
    await assert.rejects(captureWorkspaceArtifact(args), /Commit the owned changes/);
    git(workspace.directory, ['add', 'new.txt']);
    git(workspace.directory, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'checkpoint']);
    const head = git(workspace.directory, ['rev-parse', 'HEAD']);
    assert.equal((await captureWorkspaceArtifact(args)).headSha, head);
    assert.equal((await captureWorkspaceArtifact({ ...args, publish: true })).state, 'unprotected');
    assert.deepEqual(records.map(row => row.headSha), [head, head]);
  });
  console.log(`activity.test.js: ${count} passed`);
} finally {
  if (path.dirname(temporary) !== fs.realpathSync.native(os.tmpdir()) || !path.basename(temporary).startsWith('introsio-activity-')) throw new Error('Unsafe test cleanup');
  fs.rmSync(temporary, { recursive: true, force: true });
}
