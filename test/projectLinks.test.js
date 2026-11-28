import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { linkProject, readProjectLink, verifyProjectLink, githubRemoteIdentity } from '../runner/projectLinks.mjs';
const id = '0123456789abcdef01234567';
const repository = 'example/repo';
function fixture(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'introsio-link-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const root = path.join(dir, 'repo space');
    fs.mkdirSync(root);
    const git = (...args) => execFileSync('git', args, { cwd: root, stdio: ['ignore','pipe','pipe'] }).toString();
    git('init'); git('remote', 'add', 'origin', 'https://github.com/example/repo.git');
    const env = { ...process.env, INTROSIO_HOME: path.join(dir, 'state') };
    return { root, git, env, args: { id, root, repository } };
}
test('GitHub identity is canonical and rejects credentials and non-GitHub transport', () => {
    for (const url of ['https://github.com/Example/Repo.git', 'git@github.com:example/repo.git', 'ssh://git@github.com/example/repo']) assert.equal(githubRemoteIdentity(url), repository);
    for (const url of ['https://token@github.com/example/repo','https://github.com.evil/example/repo','file:///repo','ext::sh -c anything','https://github.com/example/..','https://github.com/example/repo?secret=x']) assert.throws(() => githubRemoteIdentity(url));
});
test('link is explicit, stable, read-only to human checkout, and revalidated', async t => {
    const { root, git, env, args } = fixture(t);
    fs.writeFileSync(path.join(root, 'dirty.txt'), 'human work');
    const before = git('status','--porcelain');
    assert.equal(readProjectLink(id, env), null);
    const a = await linkProject(args, env);
    const b = await linkProject(args, env);
    assert.deepEqual(a,b);
    assert.deepEqual(verifyProjectLink(id, env), a);
    assert.equal(git('status','--porcelain'), before);
    assert.equal(fs.readFileSync(path.join(root,'dirty.txt'),'utf8'), 'human work');
    git('remote','set-url','origin','https://github.com/example/other.git');
    assert.throws(() => verifyProjectLink(id, env), /does not match/);
});
test('rejects traversal, subdirectories, mismatched push remotes and corrupt state', async t => {
    const { root, git, env, args } = fixture(t);
    await assert.rejects(linkProject({ ...args, id:'../escape' }, env));
    const sub = path.join(root,'sub'); fs.mkdirSync(sub);
    await assert.rejects(linkProject({ ...args, root:sub }, env), /root/);
    git('remote','set-url','--push','origin','https://github.com/example/other.git');
    await assert.rejects(linkProject(args, env), /does not match/);
    git('remote','set-url','--push','origin','https://github.com/example/repo.git');
    await linkProject(args, env);
    const file = path.join(env.INTROSIO_HOME,'runner','projects',id+'.json');
    fs.writeFileSync(file,'{broken');
    await assert.rejects(linkProject(args, env), /corrupt/);
    assert.equal(fs.readFileSync(file,'utf8'),'{broken');
});
