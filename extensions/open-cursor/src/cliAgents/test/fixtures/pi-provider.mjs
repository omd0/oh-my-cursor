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
			const tool = getCurrentTools(messages)?.find(t => t.name === (delegation ? 'task' : 'oc_receipt'));
			const last = messages.at(-1);
			const priorReceipt = messages.find(m => m.role === 'toolResult' && m.toolName === 'oc_receipt');
			const receipt = priorReceipt?.content.find(p => p.type === 'text')?.text;
			const tasked = messages.some(m => m.role === 'toolResult' && m.toolName === 'task');
			const args = delegation ? { category: 'quick', prompt: 'oc-fixture-child-block', description: 'Hold until cancelled', task_summary: 'Fixture subagent', run_in_background: true, tools: [] } : { key: 'test-key' };
			const call = !child && tool && !(delegation ? tasked : priorReceipt) ? { type: 'toolCall', id: delegation ? 'task-1' : 'receipt-1', name: tool.name, arguments: args } : undefined;
			const taskResult = messages.find(m => m.role === 'toolResult' && m.toolName === 'task')?.content.find(p => p.type === 'text')?.text;
			const text = delegation ? taskResult ?? 'Senpi did not expose the task tool.' : last?.role === 'toolResult' ? `Tool returned ${receipt}` : `Previous receipt: ${receipt ?? 'not available'}`;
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
					stream.push({ type: 'toolcall_end', contentIndex: 0, toolCall: call, partial: output });
				} else {
					output.content.push({ type: 'text', text });
					stream.push({ type: 'text_start', contentIndex: 0, partial: output });
					stream.push({ type: 'text_delta', contentIndex: 0, delta: text, partial: output });
					stream.push({ type: 'text_end', contentIndex: 0, content: text, partial: output });
				}
				stream.push({ type: 'done', reason: output.stopReason, message: output });
				stream.end();
			});
			return stream;
		},
	});
}
