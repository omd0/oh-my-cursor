/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GeminiLiveSession, voiceFollowUp, type GeminiLiveEvents, type VoiceProgress } from './geminiLive';

test('a follow-up without a matching voice task starts a new turn only when idle', () => {
	assert.equal(voiceFollowUp('idle'), 'send');
	assert.equal(voiceFollowUp('stopping'), 'task_stopping');
	for (const state of ['unavailable', 'working', 'needs_input'] as const) {
		assert.equal(voiceFollowUp(state), 'different_task');
	}
});

test('one spoken preview precedes completion on the same call without logging reply content', async t => {
	const socket = new Socket();
	const log: string[] = [];
	let notify!: VoiceProgress;
	let finish!: (answer: string) => void;
	const reply = new Promise<string>(resolve => { finish = resolve; });
	const session = sessionWith(socket, {
		onCodingRequest: async (_, _signal, progress) => { notify = progress; return { reply }; },
		onToolStatus: (name, status) => log.push(`${name}:${status}`),
	});
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('early'));
	await Promise.resolve();
	notify({ preview: 'المشكلة في الفلتر.' });
	notify({ preview: 'Duplicate' });
	const name = 'send_to_open_cursor';
	assert.deepEqual(socket.sent.slice(1), [{
		toolResponse: {
			functionResponses: [{
				id: 'early', name, willContinue: true, scheduling: 'WHEN_IDLE', response: { status: 'preview', reply: 'المشكلة في الفلتر.' },
			}]
		}
	}]);
	finish('Full answer');
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(log, [`${name}:submitted`, `${name}:preview`, `${name}:completed`]);
	assert.deepEqual(socket.sent[2], {
		toolResponse: {
			functionResponses: [{
				id: 'early', name, scheduling: 'WHEN_IDLE', response: { status: 'completed', reply: 'Full answer' },
			}]
		}
	});
});

class Socket extends EventTarget {
	readyState = 1;
	bufferedAmount = 0;
	binaryType = '';
	readonly sent: unknown[] = [];

	send(data: string): void { this.sent.push(JSON.parse(data)); }
	close(code: number): void { assert.equal(code, 1000); this.readyState = 3; }
	receive(message: unknown, binary = false): void {
		const json = JSON.stringify(message);
		this.dispatchEvent(new MessageEvent('message', { data: binary ? new TextEncoder().encode(json).buffer : json }));
	}
}

function sessionWith(socket: Socket, events: Partial<GeminiLiveEvents> = {}): GeminiLiveSession {
	return new GeminiLiveSession(socket, {
		onReady: () => undefined,
		onAudio: () => undefined,
		onInterrupted: () => undefined,
		onCodingRequest: async () => 'declined',
		onClosed: () => undefined,
		...events,
	});
}

test('expiry waits for a safe checkpoint, preserves buffered microphone order and never replays tools', async t => {
	const first = new Socket();
	const next = new Socket();
	const events: string[] = [];
	const session = new GeminiLiveSession(first, {
		onReady: () => events.push('ready'), onClosed: () => events.push('closed'),
		onAudio: audio => events.push(audio), onInterrupted: () => events.push('interrupt'),
		onCodingRequest: async prompt => { events.push(prompt); return 'submitted'; },
	}, () => next);
	t.after(() => session.dispose());
	first.receive({ setupComplete: {} });
	first.receive(codingCall('task'));
	first.receive({ goAway: { timeLeft: '10s' } });
	first.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'before-reply' } });
	await Promise.resolve();
	first.receive({ sessionResumptionUpdate: { resumable: false } });
	assert.equal(first.readyState, 1);
	assert.equal(first.sent.length, 1);
	first.receive({ sessionResumptionUpdate: { resumable: true, newHandle: 'after-reply' } });
	assert.equal(first.readyState, 3);
	first.dispatchEvent(new Event('close'));
	next.dispatchEvent(new Event('open'));
	session.sendAudio('AQI=');
	session.endAudio();
	assert.equal(next.sent.length, 1);
	assert.match(JSON.stringify(next.sent[0]), /"sessionResumption":\{"handle":"after-reply"\}/);
	next.receive({ setupComplete: {} });
	next.receive(codingCall('task'));
	assert.deepEqual(next.sent.slice(1), [
		{ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AQI=' } } },
		{ realtimeInput: { audioStreamEnd: true } },
	]);
	assert.deepEqual(events, ['ready', 'Add a unit test']);
});

test('Live sends the chat snapshot on connection and refreshes it on status without posting a turn', t => {
	const socket = new Socket();
	let title = 'Original chat';
	const session = sessionWith(socket, { chatContext: () => ({ title }), onAgentControl: () => 'working' });
	t.after(() => session.dispose());
	socket.dispatchEvent(new Event('open'));
	assert.match(JSON.stringify(socket.sent[0]), /Original chat/);
	socket.receive({ setupComplete: {} });
	title = 'Renamed chat';
	socket.receive(codingCall('latest', 'agent_status'));
	assert.deepEqual(socket.sent.slice(1), [{
		toolResponse: {
			functionResponses: [{
				id: 'latest', name: 'agent_status', response: { status: 'working', chat: { title } },
			}]
		}
	}]);
});

function codingCall(id: string, name = 'send_to_open_cursor'): object {
	return { toolCall: { functionCalls: [{ id, name, args: { prompt: 'Add a unit test' } }] } };
}

test('microphone PCM is sent only after Gemini acknowledges setup, including binary JSON acknowledgements', t => {
	const socket = new Socket();
	const session = sessionWith(socket);
	t.after(() => session.dispose());
	socket.dispatchEvent(new Event('open'));

	session.sendAudio('AQI=');
	assert.equal(socket.sent.length, 1);
	assert.match(JSON.stringify(socket.sent[0]), /"responseModalities":\["AUDIO"\]/);
	socket.receive({ setupComplete: {} }, true);
	session.sendAudio('AwQ=');

	assert.deepEqual(socket.sent.slice(1), [{ realtimeInput: { audio: { mimeType: 'audio/pcm;rate=16000', data: 'AwQ=' } } }]);
});

test('Live advertises chat posting and forwards dictated noncoding messages to the declared tool', async t => {
	const socket = new Socket();
	const messages: string[] = [];
	const session = sessionWith(socket, { onCodingRequest: async message => { messages.push(message); return 'submitted'; } });
	t.after(() => session.dispose());
	socket.dispatchEvent(new Event('open'));
	const { setup } = socket.sent[0] as {
		setup: {
			systemInstruction: { parts: { text: string }[] };
			tools: { functionDeclarations: { name: string; description: string }[] }[];
		}
	};
	const tool = setup.tools[0].functionDeclarations[0];
	const instructions = setup.systemInstruction.parts[0].text;
	assert.ok(instructions.includes(tool.name));
	assert.match(instructions, /type .*in chat/i);
	assert.match(tool.description, /post a message .*chat/i);
	socket.receive({ setupComplete: {} });
	socket.receive({ toolCall: { functionCalls: [{ id: 'dictation', name: tool.name, args: { prompt: 'Hello, how are you?' } }] } });
	await Promise.resolve();
	assert.deepEqual(messages, ['Hello, how are you?']);
});

test('Gemini interruption clears playback control and does not emit audio from the interrupted packet', t => {
	const socket = new Socket();
	const playback: string[] = [];
	const session = sessionWith(socket, { onAudio: audio => playback.push(audio), onInterrupted: () => playback.push('interrupt') });
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	const modelTurn = { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQI=' } }] };

	socket.receive({ serverContent: { modelTurn } });
	socket.receive({ serverContent: { modelTurn, interrupted: true } });

	assert.deepEqual(playback, ['AQI=', 'interrupt']);
});

test('only the declared coding tool reaches OpenCursor, and tool replies are correlated by call ID', async t => {
	const socket = new Socket();
	const prompts: string[] = [];
	const session = sessionWith(socket, { onCodingRequest: async prompt => { prompts.push(prompt); return 'submitted'; } });
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });

	socket.receive(codingCall('unsupported', 'run_command'));
	socket.receive(codingCall('coding'));
	socket.receive(codingCall('coding'));
	await Promise.resolve();

	assert.deepEqual(prompts, ['Add a unit test']);
	assert.deepEqual(socket.sent, [
		{ toolResponse: { functionResponses: [{ id: 'unsupported', name: 'run_command', response: { status: 'unavailable' } }] } },
		{ toolResponse: { functionResponses: [{ id: 'coding', name: 'send_to_open_cursor', response: { status: 'submitted' } }] } },
	]);
});

test('Live routes corrections separately from queued work and rejects unknown delivery without sending', async t => {
	const socket = new Socket();
	const received: string[] = [];
	const session = sessionWith(socket, {
		onCodingRequest: async (text, _signal, _progress, delivery) => {
			received.push(`${delivery}:${text}`);
			return delivery === 'steer' ? { status: 'steering', reply: Promise.resolve('Changed course') } : 'queued';
		}
	});
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	const name = 'send_to_open_cursor';
	socket.receive({
		toolCall: {
			functionCalls: [
				{ id: 'later', name, args: { prompt: 'Run tests', delivery: 'queue' } },
				{ id: 'now', name, args: { prompt: 'Use CSS', delivery: 'steer' } },
				{ id: 'bad', name, args: { prompt: 'Delete', delivery: 'force' } },
			]
		}
	});
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(received, ['queue:Run tests', 'steer:Use CSS']);
	assert.deepEqual(socket.sent, [
		{ toolResponse: { functionResponses: [{ id: 'bad', name, response: { status: 'unavailable' } }] } },
		{ toolResponse: { functionResponses: [{ id: 'later', name, response: { status: 'queued' } }] } },
		{ toolResponse: { functionResponses: [{ id: 'now', name, response: { status: 'steering' }, willContinue: true }] } },
		{ toolResponse: { functionResponses: [{ id: 'now', name, scheduling: 'WHEN_IDLE', response: { status: 'completed', reply: 'Changed course' } }] } },
	]);
});

test('voice replies use the original nonblocking tool call, not a new user message', async t => {
	const socket = new Socket();
	const session = sessionWith(socket, { onCodingRequest: async () => ({ reply: Promise.resolve('  Tests passed.  ') }) });
	t.after(() => session.dispose());
	socket.dispatchEvent(new Event('open'));
	assert.match(JSON.stringify(socket.sent[0]), /"behavior":"NON_BLOCKING"/);
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('task'));
	await new Promise(resolve => setImmediate(resolve));
	const tool = { id: 'task', name: 'send_to_open_cursor' };
	assert.deepEqual(socket.sent.slice(1), [
		{ toolResponse: { functionResponses: [{ ...tool, response: { status: 'submitted' }, willContinue: true }] } },
		{ toolResponse: { functionResponses: [{ ...tool, scheduling: 'WHEN_IDLE', response: { status: 'completed', reply: 'Tests passed.' } }] } },
	]);
});

test('cancelled calls and closed sessions never forward late agent text', async () => {
	for (const close of [false, true]) {
		const socket = new Socket();
		let finish!: (answer: string) => void;
		const reply = new Promise<string>(resolve => { finish = resolve; });
		const session = sessionWith(socket, { onCodingRequest: async () => ({ reply }) });
		socket.receive({ setupComplete: {} });
		socket.receive(codingCall('task'));
		await Promise.resolve();
		assert.equal(socket.sent.length, 1);
		if (close) { session.dispose(); }
		else { socket.receive({ toolCallCancellation: { ids: ['task'] } }); }
		finish('Private result');
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(socket.sent.length, 1);
		session.dispose();
	}
});

test('steering silently retires the previous request without reporting an unavailable tool', async t => {
	const socket = new Socket();
	const session = sessionWith(socket, { onCodingRequest: async () => ({ reply: Promise.resolve({ status: 'superseded' as const }) }) });
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('original'));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(socket.sent[1], {
		toolResponse: {
			functionResponses: [{
				id: 'original', name: 'send_to_open_cursor', scheduling: 'SILENT', response: { status: 'superseded' },
			}]
		}
	});
});

test('a stopped or failed agent turn ends readback silently', async t => {
	const socket = new Socket();
	const session = sessionWith(socket, { onCodingRequest: async () => ({ reply: Promise.resolve(undefined) }) });
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('failed'));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(socket.sent[1], {
		toolResponse: {
			functionResponses: [{
				id: 'failed', name: 'send_to_open_cursor', scheduling: 'SILENT', response: { status: 'unavailable' },
			}]
		}
	});
});

test('a call handles simultaneous captions and audio; microphone mute closes only the input turn', t => {
	const socket = new Socket();
	const seen: string[] = [];
	const session = sessionWith(socket, {
		onTranscript: (who, text, finished) => seen.push(`${who}:${text}:${finished}`),
		onAudio: data => seen.push(data),
	});
	t.after(() => session.dispose());
	socket.dispatchEvent(new Event('open'));
	assert.match(JSON.stringify(socket.sent[0]), /"inputAudioTranscription":\{\}/);
	assert.match(JSON.stringify(socket.sent[0]), /"outputAudioTranscription":\{\}/);
	socket.receive({ setupComplete: {} });
	socket.receive({
		serverContent: {
			inputTranscription: { text: 'Hello', finished: true }, outputTranscription: { text: 'Hi' },
			modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AQI=' } }] },
		}
	});
	session.endAudio();
	assert.deepEqual(seen, ['You:Hello:true', 'Gemini:Hi:false', 'AQI=']);
	assert.deepEqual(socket.sent[1], { realtimeInput: { audioStreamEnd: true } });
	assert.equal(socket.readyState, 1);
});

test('voice controls are distinct from chat submission, deduplicated and terminal on hang-up', () => {
	const socket = new Socket();
	const actions: string[] = [];
	const session = sessionWith(socket, {
		onAgentControl: action => { actions.push(action); return action === 'status' ? 'working' : 'stopping'; },
		onCodingRequest: async () => { actions.push('unexpected'); return 'submitted'; },
		onClosed: () => actions.push('closed'),
	});
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('1', 'agent_status'));
	socket.receive(codingCall('2', 'cancel_agent'));
	socket.receive(codingCall('2', 'cancel_agent'));
	socket.receive(codingCall('3', 'end_call'));
	socket.receive(codingCall('4'));
	session.sendAudio('AA==');
	assert.deepEqual(actions, ['status', 'cancel', 'closed']);
	assert.equal(socket.sent.length, 3);
	assert.equal(socket.readyState, 3);
});

test('progress follows the active task ID and can be muted without losing the final reply', async t => {
	const socket = new Socket();
	let notify!: (state: 'working' | 'needs_input') => void;
	let finish!: (text: string) => void;
	const reply = new Promise<string>(resolve => { finish = resolve; });
	const session = sessionWith(socket, {
		onCodingRequest: async (_, _signal, progress) => {
			notify = progress;
			return { reply };
		}
	});
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('task'));
	await Promise.resolve();
	notify('needs_input');
	assert.deepEqual(socket.sent[1], {
		toolResponse: {
			functionResponses: [{
				id: 'task', name: 'send_to_open_cursor', willContinue: true, scheduling: 'WHEN_IDLE', response: { status: 'needs_input' },
			}]
		}
	});
	socket.receive({ toolCall: { functionCalls: [{ id: 'quiet', name: 'set_progress_updates', args: { enabled: false } }] } });
	notify('working');
	assert.equal(socket.sent.length, 3);
	finish('Done.');
	await new Promise(resolve => setImmediate(resolve));
	assert.match(JSON.stringify(socket.sent[3]), /"reply":"Done\."/);
});

test('ending a session cancels pending approvals, stops microphone writes and ignores late events', async () => {
	const socket = new Socket();
	const signals: AbortSignal[] = [];
	const session = sessionWith(socket, {
		onCodingRequest: async (_prompt, signal) => { signals.push(signal); return 'submitted'; },
	});
	socket.receive({ setupComplete: {} });
	socket.receive(codingCall('pending'));

	session.dispose();
	session.sendAudio('AQI=');
	socket.receive(codingCall('late'));
	await Promise.resolve();

	assert.equal(socket.readyState, 3);
	assert.deepEqual(signals.map(signal => signal.aborted), [true]);
	assert.deepEqual(socket.sent, []);
});

test('connection errors stop the session exactly once without propagating the authenticated URL', t => {
	const socket = new Socket();
	const reasons: unknown[] = [];
	const session = sessionWith(socket, { onClosed: reason => reasons.push(reason) });
	t.after(() => session.dispose());

	socket.dispatchEvent(new MessageEvent('error', { data: 'wss://example.invalid/?key=sensitive' }));
	socket.dispatchEvent(new Event('close'));

	assert.deepEqual(reasons, ['connection']);
	assert.equal(socket.readyState, 3);
});

test('cancelled Gemini tool calls abort the pending handoff and do not send a response', async t => {
	const socket = new Socket();
	let observedAbort = false;
	const session = sessionWith(socket, {
		onCodingRequest: (_prompt, signal) => new Promise(resolve => signal.addEventListener('abort', () => {
			observedAbort = true;
			resolve('declined');
		}, { once: true })),
	});
	t.after(() => session.dispose());
	socket.receive({ setupComplete: {} });

	socket.receive(codingCall('coding'));
	socket.receive({ toolCallCancellation: { ids: ['coding'] } });
	await Promise.resolve();

	assert.equal(observedAbort, true);
	assert.deepEqual(socket.sent, []);
});
