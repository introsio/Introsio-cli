import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const exec = promisify(execFile);

function fixture(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'introsio-runner-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const registry = path.join(dir, 'runner', 'registry.json');
	const run = (action) => exec(process.execPath, [cli, 'runner', action, '--json'], {
		env: { ...process.env, INTROSIO_HOME: dir },
		timeout: 15_000,
	});
	return { dir, registry, run };
}

test('status is read-only and initialization persists one identity across processes', async (t) => {
	const { dir, registry, run } = fixture(t);
	assert.deepEqual(JSON.parse((await run('status')).stdout), { registered: false });
	assert.deepEqual(fs.readdirSync(dir), []);

	const replies = await Promise.all(Array.from({ length: 8 }, () => run('init')));
	const records = replies.map(({ stdout }) => JSON.parse(stdout));
	for (const record of records) assert.deepEqual(record, records[0]);
	assert.equal(records[0].registered, true);
	assert.equal(records[0].version, 1);
	assert.equal(records[0].platform, process.platform);
	assert.deepEqual(JSON.parse((await run('status')).stdout), records[0]);
	assert.deepEqual(fs.readdirSync(path.dirname(registry)), ['registry.json']);

	if (process.platform !== 'win32') {
		assert.equal(fs.statSync(path.dirname(registry)).mode & 0o777, 0o700);
		assert.equal(fs.statSync(registry).mode & 0o777, 0o600);
	}
});

test('an invalid or newer registry is preserved', async (t) => {
	const { registry, run } = fixture(t);
	await run('init');
	for (const contents of ['{broken', '{"version":9000}']) {
		fs.writeFileSync(registry, contents);
		await assert.rejects(run('init'), { stderr: /Runner registry/ });
		assert.equal(fs.readFileSync(registry, 'utf8'), contents);
	}
});

test('initialization recovers an abandoned lock directory', async (t) => {
	const { registry, run } = fixture(t);
	const lock = `${registry}.lock`;
	fs.mkdirSync(lock, { recursive: true, mode: 0o700 });
	const expired = new Date(Date.now() - 10_000);
	fs.utimesSync(lock, expired, expired);

	const { stdout } = await run('init');
	assert.equal(JSON.parse(stdout).registered, true);
	assert.equal(fs.existsSync(lock), false);
});
