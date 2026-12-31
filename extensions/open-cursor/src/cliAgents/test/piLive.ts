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
import type { SubagentStatus, ToolPart } from '../../shared/protocol';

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
		const rows: ToolPart[] = [];
		const nativeHost: TurnHost = {
			...host, toolStart: part => rows.push(part), toolUpdate: part => rows.push(part),
			subagents: { canDelegate: () => true, setControl() {}, update() {} },
		};
		for (const [mode, autoRun] of [['agent', 'ask'], ['plan', 'always'], ['agent', 'always']] as const) {
			answer = '';
			rows.length = 0;
			const frames: string[] = [];
			const native = await runPi({ ...options, mode, autoRun, host: nativeHost, signal: AbortSignal.timeout(20_000), prompt: 'oc-fixture-native-eval', rawLog: line => {
				if (/activeTools|tool_execution/.test(line)) { frames.push(line); }
			} });
			assert.equal(native.stopReason, 'done', native.error);
			if (mode === 'agent' && autoRun === 'always') {
				assert.equal(rows[0]?.status, 'running', [answer, ...frames].join('\n'));
				assert.equal(rows[0]?.title, 'Eval · Print a fixture marker');
				assert.match(String(rows[0]?.args?.code), /tool\.bash/);
				assert.equal(rows.at(-1)?.status, 'done');
				assert.match(rows.at(-1)?.output ?? '', /native-bash-ok/);
				assert.ok(rows.every(row => row.id === 'eval-1'));
			} else {
				assert.equal(answer, 'eval not exposed');
				assert.deepEqual(rows, []);
			}
		}
		console.log('Pi live: eval ran a real terminal command and updated a single chat row only in Agent with Full access');
		rows.length = 0;
		const terminal = await runPi({ ...options, autoRun: 'always', host: nativeHost, signal: AbortSignal.timeout(20_000), prompt: 'oc-fixture-native-terminal-output' });
		assert.equal(terminal.stopReason, 'done', terminal.error);
		assert.equal(rows[0]?.name, 'bash_output');
		assert.equal(rows[0]?.status, 'running');
		assert.match(rows.at(-1)?.output ?? '', /fixture-missing/);
		console.log('Pi live: native terminal session output tool reached chat');
		rows.length = 0;
		const streamed = await runPi({ ...options, autoRun: 'always', host: nativeHost, signal: AbortSignal.timeout(20_000), prompt: 'oc-fixture-native-eval split-stream' });
		assert.equal(streamed.stopReason, 'done', streamed.error);
		assert.equal(rows[0]?.status, 'streaming');
		assert.match(String(rows[0]?.args?.code), /tool\.bash/);
		assert.doesNotMatch(String(rows[0]?.args?.code), /printf/);
		assert.ok(rows.some(row => row.status === 'running'));
		assert.ok(rows.every(row => row.id === 'eval-1'));
		assert.match(rows.at(-1)?.output ?? '', /native-bash-ok/);
		console.log('Pi live: streamed partial Eval code before execution on the same row');

		let send: import('../types').LiveSteer | undefined;
		const chunks: string[] = [];
		const steered = await runPi({ ...options, signal: AbortSignal.timeout(20_000), host: { ...host, text: delta => chunks.push(delta) }, tools: {
			...options.tools, setSteer: value => { send = value; },
			async execute(call) {
				assert.ok(send);
				await send('split-stream', []);
				return options.tools.execute(call);
			},
		} });
		assert.equal(steered.stopReason, 'done', steered.error);
		assert.equal(send, undefined);
		assert.equal(chunks.length, 2, JSON.stringify(chunks));
		assert.equal(chunks[0].length, 3);
		assert.match(chunks.join(''), /editor-receipt-42$/);
		console.log('Pi live: parent steer during a tool call changed the next response and streamed two chunks');
		if (!taskPackage) { return; }

		answer = '';
		let admitted!: (row: ToolPart) => void;
		const launch = new Promise<ToolPart>(resolve => { admitted = resolve; });
		let controlledId: string | undefined;
		const states = new Set<SubagentStatus>();
		let control: SubagentControl | undefined;
		let acted: Promise<string | undefined> | undefined;
		const delegation = await runPi({ ...options, prompt: 'oc-fixture-delegation', autoRun: 'always', signal: AbortSignal.timeout(45_000), host: {
			...nativeHost,
			toolUpdate: row => {
				rows.push(row);
				if (row.name === 'task' && (row.status === 'done' || row.status === 'error')) { admitted(row); }
			},
			subagents: {
				canDelegate: () => true,
				setControl: value => { control = value; },
				update: tasks => {
					for (const task of tasks) {
						states.add(task.status);
						if (task.status === 'running' && control && !acted) {
							controlledId = task.id;
							const activeControl = control;
							acted = launch.then(() => activeControl({ action: 'transcript', taskId: task.id }))
								.then(transcript => {
									assert.equal(typeof transcript, 'string');
									return activeControl({ action: 'steer', taskId: task.id, text: 'Continue with the local fixture only.' });
								})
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
		assert.ok(rows.some(row => row.name === 'task' && row.status === 'done' && row.launches?.[0]?.title === 'Fixture subagent' && row.launches[0].id === controlledId), JSON.stringify(rows.filter(row => row.name === 'task')));
		assert.ok(states.has('cancelled'), `Senpi never reported cancellation: ${[...states].join(', ')}`);
		console.log('Pi live: steered and cancelled a real Senpi subagent and observed its running and cancelled states');
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
