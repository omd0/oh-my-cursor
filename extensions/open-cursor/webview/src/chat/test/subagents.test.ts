/* OpenCursor. MIT License. */

import type { Chat } from '../../../../src/shared/protocol';
import { assert, done, test } from '../../../../src/agent/test/harness';

async function main(): Promise<void> {
	Object.assign(globalThis, { acquireVsCodeApi: () => ({ getState: () => undefined, postMessage() {}, setState() {} }) });
	const { initialState, reducer } = await import('../store');
	const chat: Chat = {
		id: 'chat', title: 'Task session', modelId: 'cli:pi/default', mode: 'agent', createdAt: 1, updatedAt: 1,
		messages: [], todos: [], queued: [], status: 'running',
		subagentsLive: true, subagents: [{ id: 'child', title: 'Check the project', status: 'running' }],
	};

	test('subagent-only snapshots update the task tray without a new assistant message', () => {
		const before = reducer(initialState(), { kind: 'host', m: { type: 'chat', chat } });
		const cancelled: Chat = { ...chat, subagents: [{ id: 'child', title: 'Check the project', status: 'cancelled' }] };
		const next = reducer(before, { kind: 'host', m: { type: 'chat', chat: cancelled } });
		assert.strictEqual(next.chats.chat.subagents?.[0].status, 'cancelled');
	});

	test('disconnecting a subagent revokes control without discarding its last known status', () => {
		const before = reducer(initialState(), { kind: 'host', m: { type: 'chat', chat } });
		const next = reducer(before, { kind: 'host', m: { type: 'chat', chat: { ...chat, subagentsLive: false } } });
		assert.strictEqual(next.chats.chat.subagentsLive, false);
		assert.strictEqual(next.chats.chat.subagents?.[0].status, 'running');
	});

	await done('webviewState');
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
