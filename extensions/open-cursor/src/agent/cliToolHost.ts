/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Executes CLI-requested tools under the same editor policy as native agent tools.
 *--------------------------------------------------------------------------------------------*/

import { MAX_TOOL_RESULT_CHARS } from './contextLimit';
import { RepeatGuard } from './repeats';
import type { CliToolHost } from '../cliAgents/types';
import { executeToolCall, type ToolExecutionParams, type TurnTracking } from './loop';

export function createCliToolHost(params: ToolExecutionParams): CliToolHost {
	const repeats = new RepeatGuard();
	const tracking: TurnTracking = { edited: new Set(), baseline: new Map(), lintsRun: false, todoWritten: false, sent: new Set(), cleanupAttempts: 0 };
	// Senpi can issue sibling calls concurrently. Keep approvals and editor mutations in arrival order.
	let tail = Promise.resolve();
	return {
		schemas: params.tools.schemas,
		execute(call) {
			const running = tail.then(async () => {
				if (params.signal.aborted) { return { text: '', error: 'Cancelled before the tool ran.' }; }
				const result = await executeToolCall(params, { id: call.id, name: call.name, input: call.args }, repeats, tracking, MAX_TOOL_RESULT_CHARS);
				return result.isError ? { text: '', error: result.content } : { text: result.content, images: result.images };
			});
			tail = running.then(() => undefined, () => undefined);
			return running;
		},
	};
}
