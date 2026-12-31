import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { gortexContextSearch, gortexRepos, gortexSearch } from '../gortex';

test('native symbol and context searches confine daemon hits to eligible workspace files', async () => {
	const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'omc-graph-')));
	const previous = process.env.GORTEX_DAEMON_SOCKET;
	const socket = process.platform === 'win32' ? `\\\\.\\pipe\\omc-${process.pid}` : path.join(dir, 'daemon.sock');
	const file = path.join(dir, 'match.ts');
	const task = 'describe the matching behavior';
	let contextRequest: unknown;
	const server = createServer(client => {
		let hello = true;
		let context = false;
		let buffer = '';
		client.setEncoding('utf8');
		client.on('data', chunk => {
			buffer += chunk;
			if (!buffer.endsWith('\n')) { return; }
			const msg = JSON.parse(buffer);
			buffer = '';
			if (hello) {
				hello = false;
				context = msg.mode === 'mcp' && msg.cwd === dir;
				client.write(JSON.stringify({ ok: (context || msg.mode === 'control') && msg.version === 1 }) + '\n');
				return;
			}
			const tracked_repos = [{ prefix: 'local', path: dir, files: 3 }, { prefix: 'foreign', path: dir + '-other' }];
			const hits = ['foreign/match.ts', 'local/hidden.ts', 'local/match.js', 'local/match.ts', 'local/match.ts'].map(file_path => ({ file_path, line: 1 }));
			if (context) {
				contextRequest = msg;
				const relevant_symbols = hits.map(({ file_path, line }) => ({ file_path, start_line: line }));
				client.end([
					{ jsonrpc: '2.0', method: 'notifications/message' },
					{ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { relevant_symbols } } },
				].map(value => JSON.stringify(value)).join('\n') + '\n');
				return;
			}
			const result = msg.kind === 'status' ? { tracked_repos } : msg.kind === 'search_symbols' && msg.params.repo === 'local' ? { hits: msg.params.query === task ? null : hits } : {};
			client.end(JSON.stringify({ ok: true, result }) + '\n');
		});
	});
	try {
		process.env.GORTEX_DAEMON_SOCKET = socket;
		server.listen(socket);
		await once(server, 'listening');
		for (const name of ['match.ts', 'hidden.ts', 'match.js']) { await writeFile(path.join(dir, name), 'function match() {}'); }
		const signal = new AbortController().signal;
		const repos = await gortexRepos([dir], signal);
		assert.deepEqual(repos.map(r => r.prefix), ['local']);
		const options = { signal, roots: [dir], limit: 10, includeGlob: '*.ts', accepted: (f: string) => !f.endsWith('hidden.ts') };
		assert.deepEqual(await gortexSearch(repos, 'match', options), [{ file, line: 1 }]);
		assert.deepEqual(await gortexSearch(repos, task, options), []);
		assert.deepEqual(await gortexContextSearch(repos, task, options), [{ file, line: 1 }]);
		assert.deepEqual(contextRequest, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
			name: 'explore', arguments: { operation: 'context', task, options: { max_symbols: 20 }, output: { format: 'json' } },
		} });
		await assert.rejects(gortexRepos([dir], AbortSignal.abort()), { name: 'AbortError' });
	} finally {
		if (previous === undefined) { delete process.env.GORTEX_DAEMON_SOCKET; } else { process.env.GORTEX_DAEMON_SOCKET = previous; }
		server.close();
		await rm(dir, { recursive: true, force: true });
	}
});
