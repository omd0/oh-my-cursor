/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Text suggestions must not inherit a chat session, tools, or project configuration.
 *--------------------------------------------------------------------------------------------*/

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { EditorCliAgent } from '../shared/cliModels';
import { friendlyError, parseJson, rec, spawnCli, str } from './util';

interface CliTextRequest {
	readonly agent: EditorCliAgent;
	readonly binary: string;
	readonly model: string;
	readonly system: string;
	readonly user: string;
	readonly env: NodeJS.ProcessEnv;
	readonly signal: AbortSignal;
	readonly timeoutMs: number;
}

const CODEX_DISABLED = ['shell_tool', 'unified_exec', 'shell_snapshot', 'plugins', 'apps', 'computer_use', 'browser_use', 'in_app_browser', 'image_generation', 'hooks', 'multi_agent', 'multi_agent_v2', 'code_mode_host', 'view_image', 'collaboration_modes', 'goals'];

export async function runCliText(request: CliTextRequest): Promise<string> {
	const { agent, binary, model, system, user, env, signal } = request;
	if (signal.aborted) { return ''; }
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-text-'));
	const deadline = AbortSignal.timeout(request.timeoutMs);
	const stop = AbortSignal.any([signal, deadline]);
	try {
		if (signal.aborted) { return ''; }
		const selected = model === 'default' ? [] : [agent === 'codex' ? '-m' : '--model', model];
		const instructions = `${system}\n\nGenerate directly from the supplied input. Do not use tools or ask questions.`;
		const args = agent === 'codex' ? [
			'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '-s', 'read-only',
			'-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'model_reasoning_effort="low"',
			'-c', `developer_instructions=${JSON.stringify(instructions)}`, ...CODEX_DISABLED.flatMap(feature => ['--disable', feature]), ...selected, '-',
		] : [
			'--print', '--mode', 'json', '--no-session', '--no-tools', '--no-extensions', '--no-context-files', '--no-skills',
			'--no-prompt-templates', '--no-approve', '--offline', '--thinking', 'off', '--system-prompt', instructions, ...selected, '-',
		];
		let text = '';
		let failure: string | undefined;
		let completed = false;
		const child = spawnCli(binary, args, { cwd, env, signal: stop, stdin: user, onLine: line => {
			const event = parseJson(line);
			if (!event) { return; }
			if (agent === 'codex') {
				const item = rec(event.item);
				if (event.type === 'item.completed' && item?.type === 'agent_message') { text = str(item.text) ?? ''; }
				if (event.type === 'turn.failed') { failure = str(rec(event.error)?.message) ?? 'Codex turn failed.'; }
				if (event.type === 'turn.completed') { completed = true; }
			} else if (event.type === 'message_end') {
				const message = rec(event.message);
				if (message?.role !== 'assistant') { return; }
				if (message.stopReason === 'error') { failure = str(message.errorMessage) ?? 'Senpi turn failed.'; }
				if (Array.isArray(message.content)) {
					text = message.content.map(rec).map(block => block?.type === 'text' ? str(block.text) ?? '' : '').join('');
				}
				completed = message.stopReason !== 'aborted' && message.stopReason !== 'toolUse';
			}
		} });
		const result = await child.exited;
		if (signal.aborted) { return ''; }
		if (deadline.aborted) { throw new Error('The CLI model timed out.'); }
		if (result.code !== 0 || failure || !completed) {
			throw new Error(friendlyError(agent, failure ?? result.spawnError ?? (child.stderr().trim().slice(-800) || 'The CLI model did not finish.')));
		}
		return text;
	} finally {
		await fs.rm(cwd, { recursive: true, force: true });
	}
}
