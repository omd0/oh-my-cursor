import assert from 'node:assert/strict';
import { test } from 'node:test';
import { liveContext } from '../liveContext';

const chat = { title: 'Upgrade', mode: 'agent' as const, status: 'running' as const, queued: [], todos: [] };

test('Live keeps chronological visible text without attachments, thinking or tool output', () => {
	const snapshot = liveContext({ ...chat, messages: [
		{ id: '1', role: 'user', createdAt: 1, text: 'Check this', context: [{ id: 'a', kind: 'file', label: 'secret', content: 'private' }] },
		{ id: '2', role: 'assistant', createdAt: 2, done: false, parts: [
			{ type: 'thinking', text: 'private', done: true },
			{ type: 'tool', id: 't', title: 'secret', name: 'read', status: 'done', output: 'private' },
			{ type: 'text', text: 'Checking' },
		] },
	] });
	assert.deepEqual(snapshot.messages, [{ role: 'user', text: 'Check this' }, { role: 'assistant', text: 'Checking' }]);
	assert.doesNotMatch(JSON.stringify(snapshot), /private|secret/);
});

test('a long Arabic message keeps its newest text and displaces older turns', () => {
	const snapshot = liveContext({ ...chat, messages: [
		{ id: '1', role: 'user', createdAt: 1, text: 'old', context: [] },
		{ id: '2', role: 'user', createdAt: 2, text: 'ب'.repeat(5000) + 'النهاية', context: [] },
	] });
	assert.equal(snapshot.messages.length, 1);
	assert.match(snapshot.messages[0].text, /^…ب+النهاية$/);
	assert.ok(snapshot.messages[0].text.length < 2048);
});
