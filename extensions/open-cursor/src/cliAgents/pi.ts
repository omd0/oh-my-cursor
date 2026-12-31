/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Runs a supervised Pi/Senpi turn with OpenCursor's tool catalog instead of the CLI's defaults.
 *--------------------------------------------------------------------------------------------*/

import * as os from 'os';
import * as path from 'path';
import { PiRpc, PiRpcError } from './piRpc';
import { PiTasks, SENPI_EXECUTION_TOOLS, SENPI_NATIVE_TOOLS, taskLaunches } from './piTasks';
import type { ToolPart } from '../shared/protocol';
import { MODE_READONLY, type CliToolHost, type RunOptions, type RunResult } from './types';
import { num, parseJson, rec, str } from './util';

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
	// Native execution can run code outside editor approval and edit review, just like delegation.
	const canRunNative = (): boolean => options.autoRun === 'always' && !MODE_READONLY(options.mode) && host.subagents?.canDelegate() === true;
	const nativeTools = new Set<string>(canRunNative() ? SENPI_NATIVE_TOOLS.filter(name => !names.has(name)) : []);
	const executionTools = new Set<string>(SENPI_EXECUTION_TOOLS);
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
	const nativeRows = new Map<string, ToolPart>();
	const drafts = new Map<number, { id: string; raw: string }>();
	// Preview only: execution always uses the runtime's validated arguments.
	const previewEval = (update: Record<string, unknown>, resolvedName: unknown): void => {
		const index = num(update.contentIndex);
		if (index === undefined || !nativeTools.has('eval') || signal.aborted || !started) { return; }
		if (update.type === 'toolcall_start') {
			const id = str(update.id);
			if (id && (resolvedName ?? update.toolName) === 'eval') { drafts.set(index, { id, raw: '' }); }
			return;
		}
		const draft = drafts.get(index);
		if (!draft) { return; }
		if (update.type === 'toolcall_end') { drafts.delete(index); return; }
		if (update.type !== 'toolcall_delta' || draft.raw.length > 128_000) { return; }
		draft.raw += str(update.delta) ?? '';
		// Complete only the code string, dropping any unfinished escape at the chunk boundary.
		const match = /"code"\s*:\s*"((?:[^"\\]|\\(?:u[\da-fA-F]{4}|["\\/bfnrt]))*)/.exec(draft.raw);
		if (!match?.[1]) { return; }
		const code = str(parseJson(`{"code":"${match[1]}"}`)?.code);
		if (code) { host.toolUpdate({ id: draft.id, name: 'eval', type: 'tool', status: 'streaming', title: 'Eval · Writing code', args: { code } }); }
	};
	let settle: () => void = () => undefined;
	const completed = new Promise<void>(resolve => { settle = resolve; });
	let steering = 0;
	let finishing = false;
	const finishWhenIdle = (): void => {
		if (started && idle && !steering && !waitingChildren && !tasks.active) {
			finishing = true;
			settle();
		}
	};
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
			} else if (nativeTools.has(name) && canRunNative()) {
				result = { text: 'Allowed' };
			}
		}
		if (!signal.aborted) { await rpc.request('extension_request', { name: 'opencursor.tool.result', data: { id, result } }); }
	};
	const onEventError = (error: unknown): void => {
		failure = error instanceof Error ? error.message : 'Pi RPC event handling failed.';
		settle();
	};
	const textBlocks = new Map<number, string>();
	const completeText = (index: number, text: string): void => {
		const streamed = textBlocks.get(index) ?? '';
		if (text.length > streamed.length && text.startsWith(streamed)) {
			host.text(text.slice(streamed.length));
			textBlocks.set(index, text);
		}
	};
	const unsubscribe = rpc.onEvent(event => {
		switch (event.type) {
			case 'agent_start':
				started = true;
				idle = false;
				failure = undefined;
				break;
			case 'message_start':
				if (rec(event.message)?.role === 'assistant') { drafts.clear(); textBlocks.clear(); }
				break;
			case 'message_tool_arguments_reset': {
				const draft = drafts.get(num(event.contentIndex) ?? -1);
				if (draft) { draft.raw = str(event.rawArgumentPrefix) ?? ''; }
				break;
			}
			case 'message_update': {
				const update = rec(event.assistantMessageEvent);
				if (!update || signal.aborted) { break; }
				previewEval(update, event.resolvedToolName);
				const index = num(update.contentIndex) ?? 0;
				const delta = str(update.delta);
				if (delta && update.type === 'text_delta') {
					textBlocks.set(index, (textBlocks.get(index) ?? '') + delta);
					host.text(delta);
				}
				if (update.type === 'text_end') { completeText(index, str(update.content) ?? ''); }
				if (delta && update?.type === 'thinking_delta') { host.thinking(delta); }
				break;
			}
			case 'message_end': {
				const message = rec(event.message);
				if (message?.role !== 'assistant' || signal.aborted) { break; }
				if (Array.isArray(message.content)) {
					for (const [index, block] of message.content.entries()) {
						const item = rec(block);
						if (item?.type === 'text') { completeText(index, str(item.text) ?? ''); }
					}
				}
				textBlocks.clear();
				drafts.clear();
				failure = message.stopReason === 'error' ? str(message.errorMessage) ?? 'Pi could not complete the response.' : undefined;
				const totals = rec(message.usage);
				if (totals) {
					usage = { inputTokens: usage.inputTokens + (num(totals.input) ?? 0), outputTokens: usage.outputTokens + (num(totals.output) ?? 0) };
					host.usage(usage);
				}
				break;
			}
			case 'tool_execution_start': {
				const id = str(event.toolCallId);
				const name = str(event.toolName);
				if (!started || signal.aborted || !id || !name || !nativeTools.has(name) || (name !== 'task' && !executionTools.has(name)) || nativeRows.has(id)) { break; }
				const args = rec(event.args);
				if (name === 'task') {
					const count = Array.isArray(args?.tasks) ? args.tasks.length : 1;
					const title = count > 1 ? `Starting ${count} subagents` : (str(args?.task_summary) || str(args?.description) || 'Starting subagent').slice(0, 180);
					const part: ToolPart = { type: 'tool', id, name, title, status: 'running' };
					nativeRows.set(id, part);
					host.toolStart(part);
					break;
				}
				const label = name === 'eval' ? 'Eval' : name === 'bash' ? 'Terminal' : `Terminal ${name === 'kill_bash' ? 'stop' : name.slice('bash_'.length)}`;
				const command = str(args?.command);
				const code = str(args?.code);
				const detail = name === 'eval' ? str(args?.summary) ?? str(args?.action) : command ?? str(args?.bash_id);
				const preview = detail?.trim().replace(/\s+/g, ' ').slice(0, 120);
				const input = name === 'eval' && code ? { code } : name === 'bash' && command ? { command } : undefined;
				const part: ToolPart = { id, name, args: input, type: 'tool', status: 'running', title: preview ? `${label} · ${preview}` : label };
				nativeRows.set(id, part);
				host.toolStart(part);
				break;
			}
			case 'tool_execution_update':
			case 'tool_execution_end': {
				const id = str(event.toolCallId);
				const previous = id ? nativeRows.get(id) : undefined;
				if (!id || !previous || previous.name !== event.toolName || signal.aborted) { break; }
				const done = event.type === 'tool_execution_end';
				const result = rec(done ? event.result : event.partialResult);
				const content = Array.isArray(result?.content) ? result.content : [];
				const output = content.flatMap(block => {
					const item = rec(block);
					return item?.type === 'text' && typeof item.text === 'string' ? [item.text] : [];
				}).join('\n').slice(-12_000);
				const launches = previous.name === 'task' ? taskLaunches(result?.details) : [];
				// A cancellation during admission may return only a task ID as the name.
				if (launches.length === 1 && launches[0].title === launches[0].id) {
					launches[0] = { ...launches[0], title: previous.title };
				}
				// Senpi can report a failed admission inside an otherwise successful RPC.
				// Keep the tool output visible instead of folding failures into a launch count.
				const details = rec(result?.details);
				const failedLaunch = previous.name === 'task' && (details?.status === 'error' ||
					(Array.isArray(details?.items) && details.items.some(item => rec(item)?.status === 'error' || !str(rec(item)?.task_id))));
				const failed = event.isError === true || failedLaunch;
				const part: ToolPart = {
					...previous, ...(launches.length ? { launches } : {}), output: output || previous.output,
					status: done ? (failed ? 'error' : 'done') : 'running',
				};
				if (done) { nativeRows.delete(id); } else { nativeRows.set(id, part); }
				host.toolUpdate(part);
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
			rpc.request('extension_request', { name: 'opencursor.configure', data: { tools: tools.schemas, nativeTools: [...nativeTools] } }),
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
		tasks.bind(str(rec(state)?.sessionId), nativeTools.has('task') && active.includes('task'));
		await rpc.request('prompt', {
			message: options.prompt,
			...(options.images?.length ? { images: options.images.map(i => ({ type: 'image', mimeType: i.mediaType, data: i.data })) } : {}),
		});
		tools.setSteer?.(async (message, images) => {
			if (finishing || signal.aborted) { throw new Error('The Senpi turn has ended.'); }
			steering++;
			try {
				await rpc.request('steer', {
					message, whenIdle: 'start',
					...(images.length ? { images: images.map(i => ({ type: 'image', mimeType: i.mediaType, data: i.data })) } : {}),
				});
			} finally {
				steering--;
				finishWhenIdle();
			}
		});
		await Promise.race([completed, rpc.exited.then(reason => { throw new PiRpcError('prompt', reason); })]);
		if (signal.aborted) { return { stopReason: 'aborted', sessionId }; }
		return failure ? { stopReason: 'error', sessionId, error: failure } : { stopReason: 'done', sessionId };
	} catch (error) {
		if (signal.aborted) { return { stopReason: 'aborted', sessionId }; }
		return { stopReason: 'error', sessionId, error: error instanceof Error ? error.message : 'Pi RPC failed.' };
	} finally {
		finishing = true;
		tools.setSteer?.(undefined);
		tasks.close();
		unsubscribe();
		rpc.close();
		await rpc.exited;
	}
}
