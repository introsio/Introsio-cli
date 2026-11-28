import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireLock } from '../lib/lock.mjs';
import { writeJson } from '../lib/jsonFile.mjs';
import { introsioDir } from '../lib/paths.mjs';

const VERSION = 1;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const runnerDir = (env) => path.join(introsioDir(env), 'runner');
const registryFile = (env) => path.join(runnerDir(env), 'registry.json');

function privateStat(target, isExpectedType) {
	const stat = fs.lstatSync(target, { throwIfNoEntry: false });
	if (!stat) return null;
	if (!isExpectedType(stat) || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
		throw new Error(`Runner state requires a private local file or directory: ${target}`);
	}
	return stat;
}

/** Locally persisted runner identity. Unreadable or unknown state is left for recovery. */
export function readRunner(env = process.env) {
	if (!privateStat(runnerDir(env), (stat) => stat.isDirectory())) return null;
	const file = registryFile(env);
	if (!privateStat(file, (stat) => stat.isFile())) return null;
	let stored;
	try {
		stored = JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (error) {
		throw new Error('Runner registry could not be read. Restore it from a valid backup before initializing again.', { cause: error });
	}
	const { version, runnerId, hostname, platform, arch, registeredAt } = stored ?? {};
	if (version !== VERSION || typeof runnerId !== 'string' || !UUID.test(runnerId)
		|| ![hostname, platform, arch, registeredAt].every((value) => typeof value === 'string' && value.length > 0)
		|| !Number.isFinite(Date.parse(registeredAt))) {
		throw new Error('Runner registry is invalid or uses an unsupported version.');
	}
	return { version, runnerId, hostname, platform, arch, registeredAt };
}

/** Concurrent initialization always returns the identity written by the lock holder. */
export async function registerRunner(env = process.env) {
	fs.mkdirSync(runnerDir(env), { recursive: true, mode: 0o700 });
	const existing = readRunner(env);
	if (existing) return existing;
	const file = registryFile(env);
	// Keep a live holder authoritative and recover only an abandoned lock.
	const release = await acquireLock(file, { staleMs: Infinity });
	if (!release.acquired) throw new Error('Runner registry is busy. Try initialization again.');
	try {
		const registered = readRunner(env);
		if (registered) return registered;
		const runner = {
			version: VERSION,
			runnerId: randomUUID(),
			hostname: os.hostname(),
			platform: process.platform,
			arch: process.arch,
			registeredAt: new Date().toISOString(),
		};
		writeJson(file, runner, { mode: 0o600, durable: true });
		return runner;
	} finally {
		release();
	}
}
