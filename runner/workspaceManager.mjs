// Attempt-scoped workspace provisioning, no reset, no deletion, no push.
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { acquireLock } from '../lib/lock.mjs';
import { verifyProjectLink } from './projectLinks.mjs';
import { canonicalPath, introsioDir } from '../lib/paths.mjs';
import { attemptIdentity, workspacePaths, readJournal, saveJournal, listJournals } from './workspaceJournal.mjs';

const real = p => fs.realpathSync.native(p);
const same = (a,b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const execFileAsync = promisify(execFile);
function gitOptions(cwd, timeout) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    return { cwd, shell: false, windowsHide: true, encoding: 'utf8', timeout,
        maxBuffer: 8 * 1024 * 1024, env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never' } };
}
function gitArgs(args) {
    // Disable hooks and submodule execution. Only trusted local repositories
    // may be linked: worktrees are not a sandbox for untrusted Git config.
    return ['--no-optional-locks', '--no-replace-objects', '-c', 'core.longpaths=true', '-c', 'core.hooksPath=' + (process.platform === 'win32' ? 'NUL' : '/dev/null'),
        '-c', 'submodule.recurse=false', '-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never', ...args];
}
function git(cwd, args, timeout = 30000, allowFailure = false) {
    const r = spawnSync('git', gitArgs(args), gitOptions(cwd, timeout));
    if (r.error || (r.status !== 0 && !allowFailure)) throw new Error('Git workspace operation failed; existing work was retained.');
    return { ok: r.status === 0, out: (r.stdout ?? '').trimEnd() };
}
const value = (cwd,args) => git(cwd,args).out;
function branchFor(id) { return 'introsio/task/' + id.taskId + '/attempt-' + id.attemptId; }
function safeCheckout(checkout) {
    const st = fs.lstatSync(checkout, { throwIfNoEntry: false });
    if (!st) return false;
    if (!st.isDirectory() || st.isSymbolicLink() || !same(real(checkout), path.join(real(path.dirname(checkout)), path.basename(checkout)))) throw new Error('Managed checkout is redirected.');
    return true;
}
function inspectCheckout(record, paths) {
    if (!safeCheckout(paths.checkout)) return { exists: false };
    const cwd = paths.checkout;
    if (!same(real(value(cwd,['rev-parse','--show-toplevel'])),real(cwd)) ||
        !same(real(value(cwd,['rev-parse','--path-format=absolute','--git-common-dir'])),record.commonDir) ||
        value(cwd,['symbolic-ref','HEAD']) !== 'refs/heads/' + branchFor(record)) throw new Error('Workspace Git identity differs from its journal.');
    const head = value(cwd,['rev-parse','--verify','HEAD']);
    if (!git(cwd,['merge-base','--is-ancestor',record.baseSha,head],30000,true).ok) throw new Error('Workspace history no longer descends from its pinned base.');
    const status = value(cwd,['status','--porcelain=v1','--untracked-files=all']);
    const upstream = git(cwd,['rev-parse','--verify','@{u}'],30000,true);
    const ahead = upstream.ok ? Number(value(cwd,['rev-list','--count','@{u}..HEAD'])) : null;
    return { exists:true, head, dirty:status.length>0, ahead, unpushed:!upstream.ok || ahead>0 };
}
function match(record, id, link) {
    return Object.keys(id).every(k=>record[k]===id[k]) && record.repository===link.repository && same(record.commonDir,link.commonDir);
}
// Fetch the exact full SHA, without updating FETCH_HEAD, tags, human branches or
// tracking refs. The verified server packet must pin both repository and commit.
async function fetchPinned(link, id) {
    try {
        await execFileAsync('git', gitArgs(['-c','protocol.allow=never','-c','protocol.https.allow=always','-c','protocol.ssh.allow=always',
            '-c','fetch.writeCommitGraph=false','fetch','--no-tags','--no-prune','--no-prune-tags','--no-recurse-submodules',
            '--no-write-fetch-head','--no-auto-maintenance','--refmap=','origin',id.baseSha]), gitOptions(link.localRoot, 120000));
    } catch {
        throw new Error('Git workspace fetch failed; existing work was retained.');
    }
}
function ensureCommit(link,id) {
    if (value(link.localRoot,['cat-file','-t',id.baseSha])!=='commit' ||
        value(link.localRoot,['rev-parse','--verify',id.baseSha+'^{commit}'])!==id.baseSha) throw new Error('Pinned object is not the exact commit.');
}
async function verifyDependencyCommits(link, identity, snapshot, fetchCommit) {
    if (!snapshot) return;
    if (snapshot.baseSha !== identity.baseSha || !/^[a-f0-9]{64}$/.test(snapshot.signature ?? '') ||
        !Array.isArray(snapshot.inputs) || snapshot.inputs.length > 20) throw new Error('Invalid dependency reservation.');
    const heads = [...new Set(snapshot.inputs.flatMap(input => [input.integrationSha, input.artifactHeadSha]))];
    if (!heads.every(sha => /^[a-f0-9]{40}$/.test(sha ?? ''))) throw new Error('Full dependency commit IDs are required.');
    for (const sha of heads) {
        if (fetchCommit) await fetchCommit(link, { ...identity, baseSha: sha });
        ensureCommit(link, { baseSha: sha });
    }
    for (const input of snapshot.inputs) {
        if (!git(link.localRoot, ['merge-base', '--is-ancestor', input.integrationSha, identity.baseSha], 30000, true).ok) {
            throw new Error('The pinned workspace does not contain the verified dependency commit.');
        }
    }
}
/** Internal runner API: only a trusted transport may supply authorizeAttempt.
 * No provisioning CLI is exposed until the authenticated claim adapter exists.
 * The fetch dependency is injectable for isolated real-Git fixture tests. */
export async function provisionWorkspace(input, { env=process.env, authorizeAttempt, fetchCommit=fetchPinned }={}) {
    const id = attemptIdentity(input);
    if (typeof authorizeAttempt!=='function') throw new Error('Verified server attempt authorization required.');
    const authorize = async () => {
        const packet = await authorizeAttempt(id);
        const authorized = attemptIdentity(packet);
        if (!Object.keys(id).every(k=>id[k]===authorized[k]) || packet.active!==true ||
            typeof packet.repository!=='string' || !Number.isFinite(Date.parse(packet.expiresAt)) ||
            Date.parse(packet.expiresAt)<=Date.now()) throw new Error('Server attempt is stale or does not authorize this workspace.');
        return packet;
    };
    const packet = await authorize();
    const link = verifyProjectLink(id.projectId,env);
    if (packet.repository.toLowerCase()!==link.repository) throw new Error('Server repository does not match the local link.');
    const stateRoot = canonicalPath(path.join(introsioDir(env),'runner','workspaces'));
    const within = (parent,child) => { const rel=path.relative(parent,child); return rel==='' || (!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep)); };
    const checkStateRoot = () => {
        const roots = value(link.localRoot,['worktree','list','--porcelain','-z']).split('\0').filter(s=>s.startsWith('worktree ')).map(s=>canonicalPath(s.slice(9)));
        if (within(link.commonDir,stateRoot) || roots.some(r=>within(r,stateRoot))) throw new Error('Runner workspace state must be outside every existing checkout and Git metadata.');
    };
    checkStateRoot();
    const paths = workspacePaths(id,env,true);
    if (!fs.lstatSync(paths.checkout, { throwIfNoEntry: false })) {
        await fetchCommit(link, id);
        ensureCommit(link, id);
    }
    await verifyDependencyCommits(link, id, packet.dependencySnapshot, fetchCommit);
    // Lock in common Git metadata so distinct project links to the same repo
    // serialize their mutations even when using different Introsio homes.
    const release = await acquireLock(path.join(link.commonDir,'introsio-workspace'),{staleMs:Infinity,waitMs:10000});
    if (!release.acquired) throw new Error('Repository workspace lock busy; retry.');
    try {
        const current = await authorize();
        const checked = verifyProjectLink(id.projectId,env);
        if (!same(checked.commonDir,link.commonDir) || !same(checked.localRoot,link.localRoot) || checked.repository!==link.repository ||
            current.repository.toLowerCase()!==link.repository) throw new Error('Repository identity changed.');
        if (packet.dependencySnapshot?.signature !== current.dependencySnapshot?.signature) throw new Error('Dependency reservation changed during provisioning.');
        checkStateRoot();
        if (!workspacePaths(id, env)) throw new Error('Managed workspace directory changed during provisioning.');
        let record = readJournal(paths.file);
        const quarantine = (reason) => {
            if (record && match(record,id,link)) saveJournal(paths.file,{...record,state:'quarantined',reason});
            throw new Error(reason+' Existing files were retained.');
        };
        if (record && !match(record,id,link)) throw new Error('Workspace journal identity mismatch; preserve for recovery.');
        if (record?.state==='quarantined') throw new Error('Workspace quarantined; explicit recovery required.');
        if (record?.dependencySignature && record.dependencySignature !== current.dependencySnapshot?.signature) {
            return quarantine('Dependency reservation changed during the attempt.');
        }
        if (!record) {
            if (fs.lstatSync(paths.checkout,{throwIfNoEntry:false})) throw new Error('Unregistered checkout exists; preserve for recovery.');
            record = {version:1,...id,repository:link.repository,commonDir:link.commonDir,state:'provisioning',createdAt:new Date().toISOString(),
                ...(current.dependencySnapshot ? { dependencySignature: current.dependencySnapshot.signature } : {})};
            saveJournal(paths.file,record);
        }
        let existing;
        try { existing=inspectCheckout(record,paths); } catch { return quarantine('Workspace Git identity could not be verified.'); }
        if (existing.exists) {
            await verifyDependencyCommits(link, id, current.dependencySnapshot);
            if (record.state==='provisioning' && (existing.head!==id.baseSha || existing.dirty)) return quarantine('Interrupted provisioning contains unexpected work.');
            if (record.state!=='ready') saveJournal(paths.file,{...record,state:'ready'});
            return { ...id, cwd:paths.checkout, branch:branchFor(id), reused:true };
        }
        if (record.state==='ready') return quarantine('Previously registered checkout is missing.');
        // Never adopt an unrelated existing branch, including crash remnants.
        if (git(link.localRoot,['show-ref','--verify','--quiet','refs/heads/'+branchFor(id)],30000,true).ok)
            return quarantine('Attempt branch already exists without its checkout.');
        await verifyDependencyCommits(link, id, current.dependencySnapshot);
        ensureCommit(link,id);
        const final=await authorize();
        if(final.repository.toLowerCase()!==link.repository || final.dependencySnapshot?.signature !== current.dependencySnapshot?.signature)
            throw new Error('Server repository or dependency reservation changed before provisioning.');
        const last=verifyProjectLink(id.projectId,env);
        if(!same(last.commonDir,link.commonDir)||!same(last.localRoot,link.localRoot)||last.repository!==link.repository) throw new Error('Repository changed before provisioning.');
        if(safeCheckout(paths.checkout)) return quarantine('Checkout unexpectedly appeared.');
        git(link.localRoot,['worktree','add','-b',branchFor(id),'--',paths.checkout,id.baseSha],120000);
        let saved;
        try { saved=inspectCheckout(record,paths); } catch { return quarantine('Created checkout failed verification.'); }
        if(!saved.exists||saved.head!==id.baseSha||saved.dirty) return quarantine('Created checkout differs from pinned base.');
        try { const verified=await authorize(); if(verified.repository.toLowerCase()!==link.repository || verified.dependencySnapshot?.signature !== current.dependencySnapshot?.signature) throw new Error('Repository or dependency reservation changed'); } catch { return quarantine('Attempt authorization changed during provisioning.'); }
        saveJournal(paths.file,{...record,state:'ready'});
        return { ...id,cwd:paths.checkout,branch:branchFor(id),reused:false };
    } finally { release(); }
}
export function inspectWorkspace(record,env=process.env) {
    const paths=workspacePaths(record,env);
    if(!paths) return {state:'missing'};
    const persisted=readJournal(paths.file);
    if(!persisted) return {state:'orphaned'};
    try {
        const link=verifyProjectLink(persisted.projectId,env);
        if(!match(persisted,attemptIdentity(record),link)) return {state:'quarantined'};
        return {...persisted,...inspectCheckout(persisted,paths),cwd:paths.checkout};
    } catch { return {...persisted,state:'quarantined'}; }
}
export function listWorkspaces(env=process.env) {
    return listJournals(env).map(row => {
        const { telemetry, telemetryHistory, ...workspace } = row.state === 'orphaned' ? row : inspectWorkspace(row, env);
        return { ...workspace, ...(telemetry ? { telemetry: { sessionId: telemetry.sessionId, sequence: telemetry.sequence, pending: Boolean(telemetry.pending) } } : {}) };
    });
}
