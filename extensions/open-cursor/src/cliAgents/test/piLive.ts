/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Opt-in Senpi integration test; uses an isolated profile and no remote model.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { runPi } from '../pi';
import type { TurnHost } from '../types';
import type { SubagentControl } from '../piTasks';
import type { SubagentStatus } from '../../shared/protocol';

async function main(): Promise<void> {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-pi-live-'));
	try {
		const config = path.join(cwd, 'agent');
		const extensions = path.join(config, 'extensions');
		await fs.mkdir(extensions, { recursive: true });
		await fs.copyFile(path.resolve('src/cliAgents/test/fixtures/pi-provider.mjs'), path.join(extensions, 'pi-provider.mjs'));
		const taskPackage = process.env.OC_SENPI_TASK_PACKAGE;
		if (taskPackage) {
			await fs.writeFile(path.join(config, 'settings.json'), JSON.stringify({ packages: [path.resolve(taskPackage)] }));
			await fs.writeFile(path.join(config, 'omo.json'), JSON.stringify({ categories: { quick: { models: ['oc-fixture/receipt'] } } }));
		}
		let answer = '';
		const host: TurnHost = {
			text: delta => { answer += delta; }, thinking() {}, toolStart() {}, toolUpdate() {},
			requestApproval: async () => 'skip', fileOriginal() {}, fileChanged() {}, uri: p => p, usage() {},
		};
		const calls: unknown[] = [];
		const options = {
			binary: process.argv[2] ?? 'pi', model: 'oc-fixture/receipt', mode: 'agent' as const, prompt: 'Fetch the receipt.', cwd,
			autoRun: 'ask' as const, commandAllowlist: [], extraArgs: [], host,
			extensionPath: path.resolve(process.argv[3] ?? 'src/cliAgents/piExtension.ts'),
			signal: AbortSignal.timeout(40_000),
			env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, OMO_NATIVE: process.env.OMO_NATIVE, OMO_BIN: process.env.OMO_BIN, OMO_SDK_ROOT: process.env.OMO_SDK_ROOT, OMO_DAG_SDK_ROOT: process.env.OMO_DAG_SDK_ROOT, OMO_AGENT_TOOLKIT_SDK_ROOT: process.env.OMO_AGENT_TOOLKIT_SDK_ROOT, SENPI_BIN: process.env.SENPI_BIN, SENPI_RUNTIME: process.env.SENPI_RUNTIME, HOME: cwd, USERPROFILE: cwd, PI_OFFLINE: '1', SENPI_CONTEXT_FILES_AGENT_DIR_ONLY: '1', OMO_CONTEXT_FILES_AGENT_DIR_ONLY: '1', SENPI_CODING_AGENT_DIR: config, OMO_CODING_AGENT_DIR: config, PI_CODING_AGENT_DIR: config },
			tools: {
				schemas: [{ name: 'oc_receipt', description: 'Look up the requested receipt.', parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } }],
				async execute(call: { readonly args: Record<string, unknown> }) {
					calls.push(call.args);
					return { text: 'editor-receipt-42' };
				},
			},
		};

		const fresh = await runPi(options);
		assert.equal(fresh.stopReason, 'done', fresh.error);
		assert.deepEqual(calls, [{ key: 'test-key' }], answer);
		assert.equal(answer, 'Tool returned editor-receipt-42');
		assert.ok(fresh.sessionId);
		console.log('Pi live: completed a native OpenCursor host-tool call through real Senpi RPC');

		answer = '';
		const resumed = await runPi({ ...options, sessionId: fresh.sessionId, prompt: 'What receipt did the tool return last turn?' });
		assert.equal(resumed.stopReason, 'done', resumed.error);
		assert.equal(answer, 'Previous receipt: editor-receipt-42');
		assert.equal(resumed.sessionId, fresh.sessionId);
		console.log('Pi live: reopened the same durable session and retained tool history');
		if (!taskPackage) { return; }

		answer = '';
		const states = new Set<SubagentStatus>();
		let control: SubagentControl | undefined;
		let acted: Promise<string | undefined> | undefined;
		const delegation = await runPi({ ...options, prompt: 'oc-fixture-delegation', autoRun: 'always', signal: AbortSignal.timeout(45_000), host: {
			...host,
			subagents: {
				canDelegate: () => true,
				setControl: value => { control = value; },
				update: tasks => {
					for (const task of tasks) {
						states.add(task.status);
						if (task.status === 'running' && control && !acted) {
							const activeControl = control;
							acted = activeControl({ action: 'steer', taskId: task.id, text: 'Continue with the local fixture only.' })
								.then(() => activeControl({ action: 'cancel', taskId: task.id }));
							void acted.catch(() => undefined);
						}
					}
				},
			},
		} });
		assert.equal(delegation.stopReason, 'done', delegation.error);
		assert.ok(acted, `No live task control: ${[...states].join(', ')}. Reply: ${answer}`);
		assert.equal(await acted, undefined);
		assert.ok(states.has('cancelled'), `Senpi never reported cancellation: ${[...states].join(', ')}`);
		console.log('Pi live: steered and cancelled a real Senpi subagent and observed its running and cancelled states');
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
