import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai';

// A real Senpi turn with deterministic local streaming, including a host-tool round trip.
export default function (pi) {
	pi.registerProvider('oc-fixture', {
		api: 'oc-fixture',
		baseUrl: 'http://127.0.0.1',
		apiKey: 'local-test',
		models: [{ id: 'receipt', name: 'Receipt fixture', reasoning: false, input: ['text'], contextWindow: 131072, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
		streamSimple(model, { messages }, options) {
			const stream = createAssistantMessageEventStream();
			const hasUserText = needle => messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes(needle));
			const child = hasUserText('oc-fixture-child-block');
			const delegation = !child && hasUserText('oc-fixture-delegation');
			const native = hasUserText('oc-fixture-native-eval') ? 'eval' : hasUserText('oc-fixture-native-terminal-output') ? 'bash_output' : undefined;
			const tool = getCurrentTools(messages)?.find(t => t.name === (native ?? (delegation ? 'task' : 'oc_receipt')));
			const last = messages.at(-1);
			const priorReceipt = messages.find(m => m.role === 'toolResult' && m.toolName === 'oc_receipt');
			const receipt = priorReceipt?.content.find(p => p.type === 'text')?.text;
			const tasked = messages.some(m => m.role === 'toolResult' && m.toolName === 'task');
			const args = delegation ? { category: 'quick', prompt: 'oc-fixture-child-block', description: 'Hold until cancelled', task_summary: 'Fixture subagent', run_in_background: true, tools: [] } : { key: 'test-key' };
			const nativeResult = native && messages.find(m => m.role === 'toolResult' && m.toolName === native);
			const call = !child && tool && !(native ? nativeResult : delegation ? tasked : priorReceipt) ? {
				type: 'toolCall', id: native ? `${native}-1` : delegation ? 'task-1' : 'receipt-1', name: tool.name,
				arguments: native === 'bash_output' ? { bash_id: 'fixture-missing', view: 'log' } : native === 'eval' ? { language: 'js', code: 'const result = await tool.bash({ command: "printf native-bash-ok" }); print(result.text);', summary: 'Print a fixture marker', on_timeout: 'error' } : args,
			} : undefined;
			const taskResult = messages.find(m => m.role === 'toolResult' && m.toolName === 'task')?.content.find(p => p.type === 'text')?.text;
			const text = native ? nativeResult?.content.find(p => p.type === 'text')?.text ?? `${native} not exposed` : delegation ? taskResult ?? 'Senpi did not expose the task tool.' : last?.role === 'toolResult' ? `Tool returned ${receipt}` : `Previous receipt: ${receipt ?? 'not available'}`;
			const output = {
				role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: call ? 'toolUse' : 'stop', timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: 'start', partial: output });
				if (child) {
					const abort = () => {
						output.stopReason = 'aborted';
						stream.push({ type: 'error', reason: 'aborted', error: output });
						stream.end();
					};
					if (options?.signal?.aborted) { abort(); }
					else { options?.signal?.addEventListener('abort', abort, { once: true }); }
					return;
				}
				if (call) {
					output.content.push(call);
					stream.push({ type: 'toolcall_start', contentIndex: 0, partial: output });
					if (native === 'eval' && hasUserText('split-stream')) {
						const raw = JSON.stringify(call.arguments);
						const split = raw.indexOf('printf');
						for (const delta of [raw.slice(0, split), raw.slice(split)]) {
							stream.push({ type: 'toolcall_delta', contentIndex: 0, delta, partial: output });
						}
					}
					stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: output });
				} else {
					output.content.push({ type: 'text', text });
					stream.push({ type: 'text_start', contentIndex: 0, partial: output });
					const chunks = hasUserText('split-stream') ? [text.slice(0, 3), text.slice(3)] : [text];
					for (const delta of chunks) { stream.push({ type: 'text_delta', contentIndex: 0, delta, partial: output }); }
					stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: output });
				}
				stream.push({ type: 'done', reason: output.stopReason, message: output });
				stream.end();
			});
			return stream;
		},
	});
}
