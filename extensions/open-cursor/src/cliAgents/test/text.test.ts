/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runCliText } from '../text';

async function fixture(t: TestContext, body: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-editor-cli-test-'));
	t.after(() => fs.rm(dir, { recursive: true, force: true }));
	const script = path.join(dir, 'fixture.cjs');
	await fs.writeFile(script, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
	if (process.platform !== 'win32') { return script; }
	const cmd = path.join(dir, 'fixture.cmd');
	await fs.writeFile(cmd, '@node "%~dp0\\fixture.cjs" %*\r\n');
	return cmd;
}

const request = {
	system: 'Return only the requested edit.', user: 'Fill the cursor with a number.', model: 'default',
	env: process.env, signal: new AbortController().signal, timeoutMs: 5000,
};

for (const [agent, frames] of [
	['codex', [
		{ type: 'item.completed', item: { type: 'agent_message', text: 'I will fill the cursor.' } },
		{ type: 'item.completed', item: { type: 'agent_message', text: '42' } },
		{ type: 'turn.completed' },
	]],
	['pi', [
		{ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'not the answer' }] } },
		{ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'never insert this' }, { type: 'text', text: '42' }] } },
	]],
] as const) {
	test(`${agent} yields only the final generated code`, async t => {
		const binary = await fixture(t, `
			let input = '';
			process.stdin.on('data', chunk => { input += chunk; });
			process.stdin.on('end', () => {
				if (input !== ${JSON.stringify(request.user)}) process.exit(3);
				for (const frame of ${JSON.stringify(frames)}) console.log(JSON.stringify(frame));
			});
		`);
		assert.equal(await runCliText({ ...request, agent, binary }), '42');
	});
}

test('a failed turn does not return a partial completion', async t => {
	const binary = await fixture(t, `
		console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'incomplete' } }));
		console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Local fixture failed' } }));
	`);
	await assert.rejects(runCliText({ ...request, agent: 'codex', binary }), /Local fixture failed/);
});

test('an already-canceled suggestion does not start the CLI', async () => {
	const signal = AbortSignal.abort();
	assert.equal(await runCliText({ ...request, agent: 'pi', binary: 'unused', signal }), '');
});

test('a hanging CLI is stopped at the suggestion deadline', async t => {
	const binary = await fixture(t, 'process.stdin.resume(); setInterval(() => {}, 1000);');
	await assert.rejects(runCliText({ ...request, agent: 'pi', binary, timeoutMs: 250 }), /timed out/);
});
