import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { acquireLock } from '../lib/lock.mjs';

function git(cwd, args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    const result = spawnSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], {
        cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', windowsHide: true, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    });
    if (result.status !== 0) throw new Error('Cannot read workspace Git metadata.');
    return result.stdout.trimEnd();
}

async function locked(file, work) {
    const release = await acquireLock(file, { waitMs: 30000, staleMs: Infinity });
    if (!release.acquired) throw new Error('Activity collector is busy.');
    try { return await work(); } finally { release(); }
}

// Mirrored at the API boundary in backend-node/src/utils/agentActivity.js.
export function activityPath(value) {
	if (typeof value !== 'string' || value.length > 240 || /[\x00-\x1f\x7f\\:]/.test(value) || value.startsWith('/')) return null;
	const parts = value.split('/');
	if (parts.some((part) => !part || part === '.' || part === '..')) return null;
	if (parts.some((part) => /^(?:\.git|node_modules|dist|build|coverage|\.next|\.cache|vendor|\.aws|\.ssh)$/i.test(part))) return null;
	if (parts.some((part) => /^(?:\.env(?:\..*)?|credentials(?:\..*)?|secrets?(?:\..*)?|id_rsa|id_ed25519)$/i.test(part)) || /\.(?:pem|p12|pfx|key|keystore)$/i.test(value)) return null;
	if (/(?:gh[pousr]_|sk_live_|sk-proj-|AKIA)[a-zA-Z0-9_-]{8,}/.test(value) || /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(value)) return null;
	return value;
}

export function parseStatus(porcelain, limit = 200) {
	const entries = porcelain.split('\0');
	const files = [];
	let complete = true;
	for (let i = 0; i < entries.length; i += 1) {
		const row = entries[i];
		if (!row) continue;
		let file;
		if (row.startsWith('? ')) file = { path: row.slice(2), index: '?', worktree: '?', kind: 'file' };
		else if (/^[12u] /.test(row)) {
			const fields = row.split(' ');
			const type = fields[0];
			const count = type === '1' ? 8 : type === '2' ? 9 : 10;
			const modes = fields.slice(3, type === 'u' ? 7 : 6);
			file = { path: fields.slice(count).join(' '), index: fields[1]?.[0], worktree: fields[1]?.[1],
				kind: type === 'u' ? 'conflict' : fields[2]?.startsWith('S') ? 'submodule' : modes.includes('120000') ? 'symlink' : 'file' };
			if (type === '2') file.previousPath = entries[++i];
		} else { complete = false; continue; }
		if (!activityPath(file.path) || (file.previousPath && !activityPath(file.previousPath))) continue;
		if (files.length >= limit) { complete = false; continue; }
		files.push(file);
	}
	return { files, complete };
}

export function collectSnapshot(directory) {
	const { files, complete } = parseStatus(git(directory, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none']));
	return { head: git(directory, ['rev-parse', 'HEAD']), files, complete };
}

// Local metadata repairs missed watch events even while Git's XY status stays
// "modified" across several saves. These stat values never leave the runner.
export function snapshotFingerprint(directory, snapshot) {
	const metadata = snapshot.files.map((file) => {
		try {
			const stat = fs.lstatSync(path.join(directory, file.path));
			return [file.path, stat.mtimeMs, stat.size, stat.ino];
		} catch { return [file.path, null]; }
	});
	return JSON.stringify([snapshot, metadata]);
}

export function activityClient({ baseUrl = 'https://api.introsio.app/api/v1', accessToken = () => process.env.INTROSIO_ACTIVITY_ACCESS_TOKEN, fetcher = fetch } = {}) {
	const url = new URL(baseUrl);
	if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Activity transport requires HTTPS or loopback HTTP.');
	return async (method, route, body, token) => {
		const access = await accessToken();
		if (!access) throw new Error('Set INTROSIO_ACTIVITY_ACCESS_TOKEN outside model context to enable activity reporting.');
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 10000);
		const endpoint = `${baseUrl.replace(/\/$/, '')}/agent-activity${route}`;
		const headers = { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json', ...(token ? { 'X-Agent-Session': token } : {}) };
		const send = (requestHeaders) => fetcher(endpoint, { method, redirect: 'error', signal: controller.signal,
			headers: requestHeaders, ...(body ? { body: JSON.stringify(body) } : {}) });
		try {
			let response;
			try { response = await send(headers); }
			catch (error) {
				// A heartbeat is safe to repeat when a reused connection was closed.
				if (method !== 'POST' || !route.endsWith('/heartbeat') || controller.signal.aborted ||
					!['ECONNRESET', 'UND_ERR_SOCKET'].includes(error.cause?.code ?? error.code)) throw error;
				response = await send({ ...headers, Connection: 'close' });
			}
			if (!response.ok) throw Object.assign(new Error(`Activity request refused (${response.status}).`), { status: response.status });
			return (await response.json()).data;
		} finally { clearTimeout(timer); }
	};
}

// One collector owns a workspace's sequence. Pending observations are journaled
// before sending, so response loss and restart resend the exact same payload.
export async function watchActivity(root, attemptId, { client, provider = 'manual', headless = false, signal, intervalMs = 15000, once = false, newSession = false, onError = () => {}, workspaceStore } = {}) {
	if (typeof attemptId !== 'string' || !/^[a-f0-9-]{36}$/.test(attemptId)) throw new Error('Invalid attempt id.');
	if (signal?.aborted) return { cancelled: true };
	if (!workspaceStore || typeof client !== 'function') throw new Error('An authenticated activity client is required.');
	return locked(path.join(root, `activity-${attemptId}`), async () => {
		const state = await workspaceStore.read();
		const workspace = state.workspaces.find((row) => row.attemptId === attemptId && row.state !== 'removed');
		if (!workspace) throw new Error('Unknown active workspace.');
		await workspaceStore.verify();
		const prefix = `/projects/${encodeURIComponent(workspace.projectId)}/sessions`;
		const update = (work) => workspaceStore.update(work);
		let telemetry = workspace.telemetry;
		if (newSession && telemetry) {
			const retired = { sessionId: telemetry.sessionId, sequence: telemetry.sequence, pending: telemetry.pending, retiredAt: new Date().toISOString() };
			await update((row) => { row.telemetryHistory = [...(row.telemetryHistory ?? []), retired].slice(-5); row.telemetry = null; });
			telemetry = null;
		}
		if (!telemetry) {
			const session = await client('POST', prefix, { runnerId: state.runnerId, attemptId, workspaceId: path.basename(workspace.directory), taskId: workspace.taskId,
				provider, capabilities: { watch: true, rescan: true, headless } });
			telemetry = { sessionId: session.sessionId, token: session.token, sequence: 0, pending: null };
			await update((row) => { row.telemetry = telemetry; });
		}
		const route = `${prefix}/${encodeURIComponent(telemetry.sessionId)}`;
		let changed = true;
		let retryDelay = 500;
		let watcher;
		try {
			try {
				watcher = fs.watch(workspace.directory, { recursive: true }, (_event, filename) => {
					if (!filename || activityPath(String(filename).split(path.sep).join('/'))) changed = true;
				});
				watcher.on('error', () => { changed = true; });
			} catch { /* Periodic scans cover platforms without recursive watches. */ }
			let previous = null;
			let lastScan = 0;
			let lastHeartbeat = 0;
			do {
				try {
					if (!telemetry.pending && (changed || Date.now() - lastScan >= intervalMs || once)) {
						await workspaceStore.verify();
						const snapshot = collectSnapshot(workspace.directory);
						const signature = snapshotFingerprint(workspace.directory, snapshot);
						const observedEvent = changed && snapshot.files.length > 0;
						changed = false;
						lastScan = Date.now();
						if (signature !== previous || observedEvent) {
							telemetry.pending = { sequence: telemetry.sequence + 1, ...snapshot };
							await update((row) => { row.telemetry = telemetry; });
							previous = signature;
						}
					}
					if (telemetry.pending) {
						const reply = await client('POST', `${route}/observations`, telemetry.pending, telemetry.token);
						telemetry.sequence = reply.sequence;
						telemetry.pending = null;
						if (reply.refresh) previous = null;
						await update((row) => { row.telemetry = telemetry; });
					}
					if (Date.now() - lastHeartbeat >= intervalMs) {
						const reply = await client('POST', `${route}/heartbeat`, null, telemetry.token);
						if (!reply.active) return { ended: true };
						lastHeartbeat = Date.now();
					}
					retryDelay = 500;
				} catch (error) {
					onError(error);
					if (once || [400, 401, 403, 404, 409].includes(error.status)) throw error;
					retryDelay = Math.min(30000, retryDelay * 2);
				}
				if (!once) await delay(retryDelay + Math.floor(Math.random() * retryDelay / 4), undefined, { signal }).catch((error) => { if (error.name !== 'AbortError') throw error; });
			} while (!once && !signal?.aborted);
			return { sessionId: telemetry.sessionId, sequence: telemetry.sequence };
		} finally { watcher?.close(); }
	});
}
