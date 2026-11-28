// Per-attempt resources for trusted provider adapters. Not an OS sandbox.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { privateDir, workspacePaths } from './workspaceJournal.mjs';
import { inspectWorkspace } from './workspaceManager.mjs';

const SAFE = new Set(['PATH','PATHEXT','SYSTEMROOT','WINDIR','COMSPEC','LANG','LC_ALL','LC_CTYPE','TERM','TZ','NUMBER_OF_PROCESSORS','PROCESSOR_ARCHITECTURE']);
export function isolatedEnvironment(source, resources) {
    const result = Object.create(null);
    for (const [key,value] of Object.entries(source ?? {})) {
        if (SAFE.has(key.toUpperCase()) && typeof value === 'string' && !value.includes('\0')) result[key] = value;
    }
    // Never inherit the user's HOME, token variables, Git overrides, NODE_OPTIONS,
    // proxy credentials or dotenv settings. Provider auth is a separate capability.
    return Object.assign(result, {
        HOME: resources.home, USERPROFILE: resources.home, TMP: resources.tmp, TEMP: resources.tmp, TMPDIR: resources.tmp,
        XDG_CONFIG_HOME: resources.config, XDG_CACHE_HOME: resources.cache,
        XDG_DATA_HOME: resources.data, INTROSIO_BUILD_DIR: resources.build,
        GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never',
    });
}

export function prepareResources(identity, env = process.env) {
    const workspace = inspectWorkspace(identity, env);
    if (workspace.state !== 'ready' || !workspace.exists) throw new Error('A verified ready workspace is required.');
    const paths = workspacePaths(identity, env);
    const dir = path.join(paths.dir, 'resources');
    privateDir(dir, true);
    const resources = { cwd: workspace.cwd };
    for (const name of ['home','tmp','config','cache','data','build']) {
        const target = path.join(dir, name);
        privateDir(target, true);
        resources[name] = target;
    }
    return resources;
}

// Hold the actual socket while allocating; release is idempotent. Once released,
// the provider must bind immediately or handle EADDRINUSE (no false guarantee).
export async function reserveLoopbackPort() {
    const server = net.createServer(socket => socket.destroy());
    await new Promise((resolve,reject) => {
        server.once('error',reject);
        server.listen({ host:'127.0.0.1',port:0,exclusive:true },resolve);
    });
    const {port} = server.address();
    let pending;
    return { port, release() {
        if (!pending) pending = new Promise((resolve,reject) => server.close(error => error ? reject(error) : resolve()));
        return pending;
    }};
}
