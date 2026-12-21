/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Runs a supervised Pi/Senpi turn with OpenCursor's tool catalog instead of the CLI's defaults.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as path from 'path';
import { PiRpc, PiRpcError } from './piRpc';
import { PiTasks, SENPI_TASK_TOOLS } from './piTasks';
import { MODE_READONLY, type CliToolHost, type RunOptions, type RunResult } from './types';
import { num, rec, str } from './util';

type PiOptions = RunOptions & { readonly extensionPath: string; readonly tools: CliToolHost; readonly system?: string };

export async function listPiModels(binary: string, env: NodeJS.ProcessEnv): Promise<{ id: string; label: string }[]> {
	const rpc = new PiRpc(binary, ['--no-session', '--offline', '--no-approve', '--no-extensions'], {
		cwd: os.tmpdir(), env, signal: AbortSignal.timeout(6000),
	});
	try {
		const models = rec(await rpc.request('get_available_models'))?.models;
		if (!Array.isArray(models)) { return []; }
		const out = new Map<string, { id: string; label: string }>();
		for (const value of models) {
			const model = rec(value);
			const provider = str(model?.provider);
			const name = str(model?.id);
			if (!provider || !name) { continue; }
			const id = `${provider}/${name}`;
			out.set(id, { id, label: `${str(model?.name) || name} · ${provider}` });
		}
		return [...out.values()];
	} catch (error) {
		if (error instanceof PiRpcError) { return []; }
		throw error;
	} finally {
		rpc.close();
		await rpc.exited;
	}
}

export async function runPi(options: PiOptions): Promise<RunResult> {
	const { signal, host, tools } = options;
	if (signal.aborted) { return { stopReason: 'aborted', sessionId: options.sessionId }; }
	const names = new Set(tools.schemas.map(t => t.name));
	// Senpi children execute under Senpi's native policy, not the editor's tool channel.
	const nativeTools: readonly string[] = options.autoRun === 'always' && !MODE_READONLY(options.mode) && host.subagents ? SENPI_TASK_TOOLS : [];
	const allowed = new Set([...names, ...nativeTools]);
	const args = ['--extension', options.extensionPath, ...(allowed.size ? ['--tools', [...allowed].join(',')] : ['--no-tools'])];
	if (options.model && options.model !== 'default') { args.push('--model', options.model); }
	if (options.system) { args.push('--append-system-prompt', options.system); }
	if (options.effort && options.effort !== 'auto') { args.push('--thinking', options.effort); }
	if (options.sessionId) { args.push('--session', options.sessionId); }
	if (options.mode === 'help') { args.push('--no-session', '--no-context-files'); }
	const rpc = new PiRpc(options.binary, args, {
		cwd: options.cwd, signal, rawLog: options.rawLog,
		env: { ...options.env, SENPI_RPC_CLIENT_CAPABILITIES: 'extension_events', OMO_RPC_CLIENT_CAPABILITIES: 'extension_events' },
	});

	const tasks = new PiTasks(rpc, host.subagents);
	let sessionId = options.sessionId;
	let started = false;
	let idle = false;
	let waitingChildren = false;
	let failure: string | undefined;
	let usage = { inputTokens: 0, outputTokens: 0 };
	const seen = new Set<string>();
	let settle: () => void = () => undefined;
	const completed = new Promise<void>(resolve => { settle = resolve; });
	const finishWhenIdle = (): void => { if (started && idle && !waitingChildren && !tasks.active) { settle(); } };
	const dispatch = async (data: Record<string, unknown>): Promise<void> => {
		const name = str(data.name);
		const id = str(data.id);
		const args = rec(data.args);
		if (!id || seen.has(id)) { return; }
		seen.add(id);
		let result: Awaited<ReturnType<CliToolHost['execute']>> = { text: '', error: 'This tool call is not allowed in the current OpenCursor turn.' };
		if (started && !signal.aborted && name && args) {
			if (names.has(name)) {
				result = await tools.execute({ name, id, args }).catch(error => ({ text: '', error: error instanceof Error ? error.message : 'OpenCursor tool execution failed.' }));
			} else if (nativeTools.includes(name) && host.subagents?.canDelegate()) {
				result = { text: 'Allowed' };
			}
		}
		if (!signal.aborted) { await rpc.request('extension_request', { name: 'opencursor.tool.result', data: { id, result } }); }
	};
	const onEventError = (error: unknown): void => {
		failure = error instanceof Error ? error.message : 'Pi RPC event handling failed.';
		settle();
	};
	const unsubscribe = rpc.onEvent(event => {
		switch (event.type) {
			case 'agent_start':
				started = true;
				idle = false;
				failure = undefined;
				break;
			case 'message_update': {
				const update = rec(event.assistantMessageEvent);
				const delta = str(update?.delta);
				if (delta && update?.type === 'text_delta') { host.text(delta); }
				if (delta && update?.type === 'thinking_delta') { host.thinking(delta); }
				break;
			}
			case 'message_end': {
				const message = rec(event.message);
				if (message?.role !== 'assistant') { break; }
				failure = message.stopReason === 'error' ? str(message.errorMessage) ?? 'Pi could not complete the response.' : undefined;
				const totals = rec(message.usage);
				if (totals) {
					usage = { inputTokens: usage.inputTokens + (num(totals.input) ?? 0), outputTokens: usage.outputTokens + (num(totals.output) ?? 0) };
					host.usage(usage);
				}
				break;
			}
			case 'extension_event': {
				const data = rec(event.data);
				if (event.name === 'opencursor.tool.call' && data) { void dispatch(data).catch(onEventError); }
				if (event.name === 'omo.task.updated') { tasks.receive(data); finishWhenIdle(); }
				break;
			}
			case 'extension_ui_request': {
				const id = str(event.id);
				if (id && ['confirm', 'input', 'select', 'editor', 'question'].includes(str(event.method) ?? '')) {
					void rpc.request('extension_ui_response', { uiRequestId: id, cancelled: true }).catch(onEventError);
				}
				break;
			}
			case 'session_lifecycle': {
				const lifecycle = rec(event.lifecycle);
				waitingChildren = lifecycle?.state === 'waiting_children' || (num(rec(lifecycle?.waitingOn)?.children) ?? 0) > 0;
				finishWhenIdle();
				break;
			}
			case 'agent_idle':
				idle = true;
				finishWhenIdle();
				break;
		}
	});
	try {
		const [state, configured] = await Promise.all([
			rpc.request('get_state'),
			rpc.request('extension_request', { name: 'opencursor.configure', data: { tools: tools.schemas, nativeTools } }),
		]);
		const file = str(rec(state)?.sessionFile);
		if (sessionId && (!file || path.resolve(file) !== path.resolve(sessionId))) {
			return { stopReason: 'error', error: 'Session not found: Pi did not reopen the requested session.' };
		}
		sessionId = file;
		const active = rec(configured)?.activeTools;
		if (!Array.isArray(active) || ![...names].every(name => active.includes(name)) || !active.every(name => typeof name === 'string' && allowed.has(name))) {
			return { stopReason: 'error', error: 'Pi did not activate the OpenCursor tool catalog. No prompt was sent.' };
		}
		tasks.bind(str(rec(state)?.sessionId), nativeTools.length > 0 && active.includes('task'));
		await rpc.request('prompt', {
			message: options.prompt,
			...(options.images?.length ? { images: options.images.map(i => ({ type: 'image', mimeType: i.mediaType, data: i.data })) } : {}),
		});
		await Promise.race([completed, rpc.exited.then(reason => { throw new PiRpcError('prompt', reason); })]);
		if (signal.aborted) { return { stopReason: 'aborted', sessionId }; }
		return failure ? { stopReason: 'error', sessionId, error: failure } : { stopReason: 'done', sessionId };
	} catch (error) {
		if (signal.aborted) { return { stopReason: 'aborted', sessionId }; }
		return { stopReason: 'error', sessionId, error: error instanceof Error ? error.message : 'Pi RPC failed.' };
	} finally {
		tasks.close();
		unsubscribe();
		rpc.close();
		await rpc.exited;
	}
}
