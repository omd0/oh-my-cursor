/* OpenCursor. MIT License. Native Gortex control protocol, independent of MCP. */
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { realpath } from 'node:fs/promises';
import { minimatch } from 'minimatch';

function socketPath(): string {
	const { GORTEX_DAEMON_SOCKET, XDG_RUNTIME_DIR, XDG_CACHE_HOME } = process.env;
	if (GORTEX_DAEMON_SOCKET) { return GORTEX_DAEMON_SOCKET; }
	if (process.platform === 'linux' && XDG_RUNTIME_DIR) { return path.join(XDG_RUNTIME_DIR, 'gortex.sock'); }
	const cache = XDG_CACHE_HOME && path.isAbsolute(XDG_CACHE_HOME) ? path.join(XDG_CACHE_HOME, 'gortex') : path.join(homedir(), '.gortex', 'cache');
	return path.join(cache, 'daemon.sock');
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

type Request = { kind: 'status' } | { kind: 'search_symbols'; params: { query: string; limit: number; repo?: string; path?: string } };

function control(request: Request, signal: AbortSignal): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		const socket = createConnection(socketPath());
		const cancel = () => socket.destroy(new Error('Gortex request cancelled'));
		const timer = setTimeout(() => socket.destroy(new Error('Gortex request timed out')), 5000);
		signal.addEventListener('abort', cancel, { once: true });
		socket.once('close', () => {
			clearTimeout(timer);
			signal.removeEventListener('abort', cancel);
			reject(new Error('Gortex closed the connection before replying'));
		});
		socket.once('error', reject);
		socket.once('connect', () => socket.write(JSON.stringify({ version: 1, mode: 'control', client: 'open-cursor' }) + '\n'));
		let handshake = true;
		let buffer = '';
		socket.setEncoding('utf8');
		socket.on('data', chunk => {
			buffer += chunk;
			if (buffer.length > 8 * 1024 * 1024) { socket.destroy(new Error('Gortex response too large')); return; }
			if (!buffer.includes('\n')) { return; }
			try {
				const reply: unknown = JSON.parse(buffer);
				buffer = '';
				if (!record(reply) || reply.ok !== true) { throw new Error(record(reply) && typeof reply.error_msg === 'string' ? reply.error_msg : 'Invalid Gortex response'); }
				if (handshake) {
					handshake = false;
					socket.write(JSON.stringify(request) + '\n');
					return;
				}
				if (!record(reply.result)) { throw new Error('Missing Gortex result'); }
				resolve(reply.result);
			} catch (error) { reject(error); }
			socket.destroy();
		});
	});
}

function contains(root: string, file: string): boolean {
	const rel = path.relative(root, file);
	return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

export async function gortexRepos(roots: readonly string[], signal: AbortSignal) {
	if (!roots.length) { return []; }
	const { tracked_repos } = await control({ kind: 'status' }, signal);
	if (!Array.isArray(tracked_repos)) { throw new Error('Gortex did not report its repositories'); }
	return tracked_repos.flatMap((repo: unknown) => {
		if (!record(repo) || typeof repo.prefix !== 'string' || typeof repo.path !== 'string' || repo.missing || repo.unloaded || !path.isAbsolute(repo.path)) { return []; }
		const dir = repo.path;
		if (!roots.some(root => contains(root, dir) || contains(dir, root))) { return []; }
		return [{ dir, prefix: repo.prefix, ...(typeof repo.store_path === 'string' && repo.store_path ? { store: repo.store_path } : {}), files: Number(repo.files) || 0, nodes: Number(repo.nodes) || 0, degraded: !!repo.index_degraded }];
	});
}

type Repos = Awaited<ReturnType<typeof gortexRepos>>;
interface Options {
	readonly signal: AbortSignal;
	readonly limit: number;
	readonly includeGlob?: string;
	readonly roots: readonly string[];
	readonly accepted: (file: string) => boolean;
}

export async function gortexSearch(repos: Repos, query: string, opts: Options) {
	const results: { file: string; line: number }[] = [];
	if (!repos.length || !query.trim()) { return results; }
	const single = repos.length === 1 ? repos[0] : undefined;
	const { hits } = await control({ kind: 'search_symbols', params: { query, limit: Math.min(200, opts.limit * 10), repo: single?.prefix, path: single?.dir } }, opts.signal);
	if (hits === null) { return results; }
	if (!Array.isArray(hits)) { throw new Error('Invalid Gortex search results'); }
	const seen = new Set<string>();
	for (const hit of hits) {
		opts.signal.throwIfAborted();
		if (!record(hit) || typeof hit.file_path !== 'string' || typeof hit.line !== 'number' || !Number.isSafeInteger(hit.line) || hit.line < 1) { continue; }
		const key = hit.file_path;
		const repo = repos.find(r => key.startsWith(r.prefix + '/'));
		if (!repo) { continue; }
		const file = path.resolve(repo.dir, key.slice(repo.prefix.length + 1));
		const root = opts.roots.find(r => contains(r, file));
		if (!root || !contains(repo.dir, file) || !opts.accepted(file)) { continue; }
		const glob = opts.includeGlob;
		if (glob && !minimatch(path.relative(root, file).split(path.sep).join('/'), glob, { dot: true, matchBase: !glob.includes('/') })) { continue; }
		if (seen.has(`${file}:${hit.line}`) || await realpath(file).catch(() => undefined) !== file) { continue; }
		seen.add(`${file}:${hit.line}`);
		results.push({ file, line: hit.line });
		if (results.length >= opts.limit) { break; }
	}
	return results;
}
