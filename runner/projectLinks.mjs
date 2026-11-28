// Local, explicitly approved GitHub repository links. No network or checkout writes.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { introsioDir, canonicalPath } from '../lib/paths.mjs';
import { acquireLock } from '../lib/lock.mjs';
import { writeJson } from '../lib/jsonFile.mjs';
import { registerRunner } from './agentRegistry.mjs';

const ID = /^[a-f0-9]{24}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const VERSION = 1;
const fail = (message) => { throw new Error(message); };
function projectId(value) {
    if (typeof value !== 'string' || !ID.test(value)) fail('A lowercase 24-character project ID is required.');
    return value;
}
function githubName(value) {
    if (typeof value !== 'string' || !REPO.test(value) || ['.', '..'].includes(value.split('/')[1])) fail('Use the explicitly approved GitHub repository owner/name.');
    return value.toLowerCase();
}
export function githubRemoteIdentity(url) {
    if (typeof url !== 'string') fail('Unsupported GitHub remote.');
    const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,104})$/i.exec(url);
    if (!match) fail('Origin must use a credential-free github.com HTTPS or SSH URL.');
    return githubName(match[1].replace(/\.git$/i, ''));
}
function git(cwd, args) {
    // Do not let inherited Git overrides silently redirect operations to a
    // different repository. No shell, no network, no credential prompt.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
    const r = spawnSync('git', ['--no-optional-locks', ...args], {
        cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, shell: false,
        encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024,
    });
    if (r.error || r.status !== 0) fail('Git preflight failed. Check the local checkout and Git installation.');
    return r.stdout.trimEnd();
}
const canonical = p => fs.realpathSync.native(p);
function privateDirectory(dir, create) {
    if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) fail('Runner state directory is not private or is redirected.');
    // Windows junctions and symbolic links are rejected by lstat; canonical
    // comparison also refuses a directory redirected away from its parent.
    if (canonical(dir) !== path.join(canonical(path.dirname(dir)), path.basename(dir))) fail('Runner state directory is redirected.');
    return true;
}
function linkFile(id, env, create = false) {
    projectId(id);
    const home = path.resolve(introsioDir(env));
    const runner = path.join(home, 'runner');
    const links = path.join(runner, 'projects');
    if (!privateDirectory(runner, create) || !privateDirectory(links, create)) return null;
    return path.join(links, id + '.json');
}
export function inspectRepository(root, repository) {
    const expected = githubName(repository);
    if (typeof root !== 'string' || !root.trim()) fail('An explicit local repository root is required.');
    const localRoot = canonical(path.resolve(root));
    if (!fs.statSync(localRoot).isDirectory()) fail('Repository root must be a directory.');
    const version = /^git version (\d+)\.(\d+)/.exec(git(localRoot, ['--version']));
    if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 31)) fail('Git 2.31 or newer is required.');
    if (git(localRoot, ['rev-parse', '--is-inside-work-tree']) !== 'true' ||
        canonical(git(localRoot, ['rev-parse', '--show-toplevel'])) !== localRoot) fail('Select the repository root, not a subdirectory.');
    const commonDir = canonical(git(localRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    fs.accessSync(localRoot, fs.constants.W_OK);
    fs.accessSync(commonDir, fs.constants.W_OK);
    const fetch = git(localRoot, ['remote', 'get-url', '--all', 'origin']).split(/\r?\n/);
    const push = git(localRoot, ['remote', 'get-url', '--push', '--all', 'origin']).split(/\r?\n/);
    if (fetch.length !== 1 || push.length !== 1 ||
        githubRemoteIdentity(fetch[0]) !== expected || githubRemoteIdentity(push[0]) !== expected) fail('Origin does not match the explicitly approved repository.');
    return { repository: expected, localRoot, commonDir };
}
export function readProjectLink(id, env = process.env) {
    const file = linkFile(id, env);
    if (!file) return null;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.isSymbolicLink() || (process.platform !== 'win32' && (stat.mode & 0o077))) fail('Project link is not a private regular file.');
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('Project link is corrupt; preserve it for recovery.'); }
    if (record?.version !== VERSION || record.projectId !== id || !REPO.test(record.repository ?? '') ||
        ![record.localRoot, record.commonDir].every(v => typeof v === 'string' && path.isAbsolute(v)) ||
        !Number.isFinite(Date.parse(record.linkedAt))) fail('Project link is invalid or uses an unsupported version.');
    const { version, projectId: pid, repository, localRoot, commonDir, linkedAt } = record;
    return { version, projectId: pid, repository, localRoot, commonDir, linkedAt };
}
export async function linkProject({ id, root, repository }, env = process.env) {
    projectId(id);
    const repo = inspectRepository(root, repository);
    const state = canonicalPath(introsioDir(env));
    const inside = (p,c) => { const rel=path.relative(p,c); return rel==='' || (!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)); };
    if(inside(repo.localRoot,state)||inside(repo.commonDir,state)) fail('Runner state must be outside the human checkout and Git metadata.');
    await registerRunner(env);
    const file = linkFile(id, env, true);
    const release = await acquireLock(file, { staleMs: Infinity });
    if (!release.acquired) fail('Project link is busy; retry.');
    try {
        const existing = readProjectLink(id, env);
        if (existing) {
            if (Object.keys(repo).every(key => existing[key] === repo[key])) return existing;
            fail('Project already has a different local link. Explicit recovery or relinking is required.');
        }
        const record = { version: VERSION, projectId: id, ...repo, linkedAt: new Date().toISOString() };
        writeJson(file, record, { mode: 0o600, durable: true });
        return record;
    } finally { release(); }
}
/** Recheck on every future provisioning action; a link is not remote authorization. */
export function verifyProjectLink(id, env = process.env) {
    const record = readProjectLink(id, env);
    if (!record) fail('Project has not been explicitly linked.');
    const actual = inspectRepository(record.localRoot, record.repository);
    if (actual.localRoot !== record.localRoot || actual.commonDir !== record.commonDir) fail('Local repository identity changed; recover the link first.');
    return record;
}
