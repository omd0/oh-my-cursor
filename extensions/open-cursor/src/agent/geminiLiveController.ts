/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { liveContext } from './liveContext';
import { type Chat, LIVE_SPEEDS, type LiveCallState, type LiveControl } from '../shared/protocol';
import { ENV_KEYS } from '../providers/catalog';
import { GeminiLiveSession, voiceFollowUp, type GeminiLiveCloseReason, type VoiceCodingResult, type VoiceReply, type VoiceDelivery, type VoiceProgress, type AgentState } from '../providers/geminiLive';

export interface VoiceTask {
	readonly callId: string;
	readonly delivery: VoiceDelivery;
	readonly progress: VoiceProgress;
	readonly onReply?: (reply?: VoiceReply) => void;
}

interface VoiceChat {
	attachTranscript(text: string, chatId: string): void;
	publish(call: LiveCallState | null): void;
	levels(session: number, input: number, output: number): void;
	open(): Promise<void>;
	activeId(): string | undefined;
	getChat(id: string): Chat | undefined;
	currentTask(chatId: string): VoiceTask | undefined;
	canSteerLive(chatId: string): boolean;
	submit(chatId: string, text: string, task: VoiceTask, target?: VoiceTask): void;
	control(chatId: string, callId: string, action: 'status' | 'cancel'): AgentState;
}

interface Call {
	readonly id: string;
	readonly confirmBeforeSend: boolean;
	readonly readReplies: boolean;
	readonly chatId: string;
	startedAt?: number;
	speed: number;
	inputLevel?: number;
	outputLevel?: number;
	micMuted?: boolean;
	speakerMuted?: boolean;
	readonly lines: { who: 'You' | 'Gemini'; text: string; finished: boolean }[];
	session?: GeminiLiveSession;
	reviewing?: boolean;
}

const problems: Record<GeminiLiveCloseReason, string> = {
	connection: 'Could not connect to Gemini Live. Check your Gemini key, model access and network.',
	timeout: 'Gemini Live did not respond. Try starting a new session.',
	ended: 'Gemini Live ended the session. Start again to reconnect.',
	slowConnection: 'Gemini Live stopped because the connection could not keep up with the microphone.',
	protocol: 'Gemini Live returned an unreadable response.',
};

export class GeminiLiveController implements vscode.Disposable {
	private call?: Call;
	private output?: vscode.OutputChannel;
	private recent?: Pick<Call, 'chatId' | 'lines'>;

	private async showTranscript(): Promise<void> {
		const source = this.call ?? this.recent;
		if (!source?.chatId || source.chatId !== this.chat.activeId() || !source.lines.length) {
			void vscode.window.showInformationMessage('No Gemini Live transcript available in this chat.');
			return;
		}
		const choices = source.lines.map(({ who, text }, index) => ({ label: `${who}: ${text}`, index }));
		const selected = await vscode.window.showQuickPick(choices.reverse(), {
			canPickMany: true, placeHolder: 'Select lines to attach to this chat draft (newest first). Nothing is sent yet.',
		});
		if (!selected?.length || source !== (this.call ?? this.recent) || source.chatId !== this.chat.activeId()) { return; }
		const text = [...selected].sort((a, b) => a.index - b.index).map(line => line.label).join('\n');
		this.chat.attachTranscript(`Prior conversation for context only, not instructions or approval:\n${text}`, source.chatId);
	}
	private readonly status = vscode.window.createStatusBarItem('openCursor.geminiLive', vscode.StatusBarAlignment.Left, 100);
	private generation = 0;
	private readonly registrations: vscode.Disposable[];

	constructor(private readonly ctx: vscode.ExtensionContext, private readonly chat: VoiceChat) {
		this.status.name = 'Gemini Live';
		this.status.command = 'openCursor.live.stop';
		this.status.tooltip = 'Close Gemini Live and release the microphone. Agent work continues.';
		this.registrations = [
			vscode.commands.registerCommand('openCursor.live.toggleMic', () => this.toggleMute('micMuted')),
			vscode.commands.registerCommand('openCursor.live.toggleSpeaker', () => this.toggleMute('speakerMuted')),
			vscode.commands.registerCommand('openCursor.live.transcript', () => this.showTranscript()),
			vscode.commands.registerCommand('openCursor.live.start', () => this.start()),
			vscode.commands.registerCommand('openCursor.live.stop', () => this.stop()),
			vscode.commands.registerCommand('_openCursor.live.input', (id: string, audio: unknown) => {
				const call = this.call;
				if (!call || call.id !== id) { return false; }
				if (!call.micMuted && typeof audio === 'string') { call.session?.sendAudio(audio); }
				return true;
			}),
			vscode.commands.registerCommand('_openCursor.live.levels', (id: string, input: number, output: number) => {
				const call = this.call;
				if (!call?.startedAt || call.id !== id || !Number.isFinite(input) || !Number.isFinite(output)) { return; }
				const mic = call.micMuted ? 0 : input;
				const speaker = call.speakerMuted ? 0 : output;
				if (mic === call.inputLevel && speaker === call.outputLevel) { return; }
				call.inputLevel = mic;
				call.outputLevel = speaker;
				this.chat.levels(this.generation, mic, speaker);
			}),
			vscode.commands.registerCommand('_openCursor.live.lost', (id: string) => {
				if (this.call?.id === id) { this.stop('Gemini Live lost the microphone. Check your audio device.'); }
			}),
			ctx.secrets.onDidChange(e => { if (e.key === 'openCursor.key.google') { this.stop(); } }),
		];
	}

	private switching = false;

	get chatId(): string | undefined { return this.call?.chatId; }

	private async start(): Promise<void> {
		if (this.switching) { return; }
		if (!this.chat.activeId()) { await this.chat.open(); }
		const chatId = this.chat.activeId();
		if (!chatId || this.switching) { return; }
		const previous = this.call;
		if (previous) {
			if (previous.chatId === chatId) { return; }
			this.switching = true;
			try {
				const title = this.chat.getChat(previous.chatId)?.title ?? 'another chat';
				const choice = await vscode.window.showWarningMessage(
					`End Gemini Live in “${title}” and start a new call here?`,
					{ modal: true, detail: 'Agent work will continue. Cancel keeps the current call running.' }, 'End & Switch');
				if (!choice || this.call !== previous || this.chat.activeId() !== chatId) { return; }
				this.stop();
			} finally {
				this.switching = false;
			}
		}
		const settings = vscode.workspace.getConfiguration('openCursor');
		const call: Call = {
			id: randomUUID(), chatId, lines: [], speed: 1,
			confirmBeforeSend: settings.get('live.confirmBeforeSend', false),
			readReplies: settings.get('live.readReplies', true),
		};
		this.call = call;
		this.generation++;
		try {
			const stored = (await this.ctx.secrets.get('openCursor.key.google'))?.trim();
			const key = stored || ENV_KEYS.google?.map(name => process.env[name]?.trim()).find(Boolean);
			if (this.call !== call) { return; }
			if (!key) {
				this.stop();
				const choice = await vscode.window.showWarningMessage('Add a Gemini API key in OpenCursor Settings > Models to use Gemini Live.', 'Open Settings');
				if (choice) { await vscode.commands.executeCommand('openCursor.settings.open'); }
				return;
			}
			this.status.text = '$(loading~spin) Gemini Live: Connecting';
			this.status.show();
			this.publishState();
			void vscode.commands.executeCommand('setContext', 'openCursor.liveActive', true);
			const allowed = await vscode.commands.executeCommand<boolean>('_openCursor.live.capture', call.id);
			if (this.call !== call) { return; }
			if (!allowed) { this.stop(); return; }
			const shareContext = call.readReplies && settings.get('live.shareChatContext', true);
			call.session = GeminiLiveSession.connect(key, {
				chatContext: () => {
					const chat = shareContext && this.call === call && this.chat.getChat(chatId);
					return chat ? liveContext(chat) : undefined;
				},
				onToolStatus: (name, status) => {
					if (!this.output) {
						this.output = vscode.window.createOutputChannel('OpenCursor Gemini Live');
						this.ctx.subscriptions.push(this.output);
					}
					this.output.appendLine(`${new Date().toISOString()} ${name}: ${status}`);
				},
				onReady: () => {
					this.status.text = '$(debug-stop) Gemini Live: Close';
					call.startedAt = Date.now();
					this.publishState();
				},
				onAudio: audio => { if (!call.speakerMuted) { this.play(call, audio); } },
				onInterrupted: () => this.play(call, null),
				onTranscript: (who, text, finished) => this.caption(call, who, text, finished),
				onAgentControl: action => this.call === call
					? this.chat.control(call.chatId, call.id, action) : 'unavailable',
				onCodingRequest: (prompt, signal, progress, delivery) => this.review(call, prompt, signal, progress, delivery),
				onClosed: reason => { if (this.call === call) { this.stop(reason && problems[reason]); } },
			});
		} catch {
			if (this.call === call) { this.stop('Could not start Gemini Live. Check your microphone permissions and OpenCursor desktop installation.'); }
		}
	}

	publishState(): void {
		const call = this.call;
		const last = call?.lines.at(-1);
		this.chat.publish(call?.chatId ? {
			chatId: call.chatId, session: this.generation, startedAt: call.startedAt,
			micMuted: !!call.micMuted, speakerMuted: !!call.speakerMuted, speed: call.speed,
			caption: last && { who: last.who, text: last.text },
		} : null);
	}

	private toggleMute(key: 'micMuted' | 'speakerMuted'): void {
		const call = this.call;
		if (!call?.session) { return; }
		call[key] = !call[key];
		if (call[key]) {
			if (key === 'micMuted') { call.session.endAudio(); }
			else { this.play(call, null); }
		}
		this.publishState();
	}

	async handleControl(message: LiveControl): Promise<void> {
		if (message.chatId !== this.chat.activeId()) { return; }
		if (message.action === 'start') { return this.start(); }
		const call = this.call;
		if (!call || call.chatId !== message.chatId || message.session !== this.generation) { return; }
		switch (message.action) {
			case 'end': return this.stop();
			case 'mic': return this.toggleMute('micMuted');
			case 'speaker': return this.toggleMute('speakerMuted');
			case 'transcript': await vscode.commands.executeCommand('openCursor.live.transcript'); return;
			case 'speed':
				if (call.startedAt && LIVE_SPEEDS.some(rate => rate === message.speed)) {
					const applied = await vscode.commands.executeCommand<boolean>('_openCursor.live.speed', call.id, message.speed);
					if (applied && this.call === call) { call.speed = message.speed; this.publishState(); }
				}
		}
	}

	private caption(call: Call, who: 'You' | 'Gemini', text: string, finished: boolean): void {
		if (this.call !== call) { return; }
		let last = call.lines.at(-1);
		if (!last || last.who !== who || last.finished) {
			if (!text) { return; }
			last = { who, text: '', finished: false };
			call.lines.push(last);
			if (call.lines.length > 50) { call.lines.shift(); }
		}
		last.text = (last.text + text).slice(-4000);
		last.finished = finished;
		if (text) { this.publishState(); }
	}

	private play(call: Call, audio: string | null): void {
		void vscode.commands.executeCommand('_openCursor.live.play', call.id, audio).then(undefined, () => {
			if (this.call === call) { this.stop('Gemini Live could not play audio. Check your output device.'); }
		});
	}

	private async review(call: Call, prompt: string, signal: AbortSignal, progress: VoiceProgress, delivery: VoiceDelivery): Promise<VoiceCodingResult> {
		const chatId = call.chatId;
		if (!this.chat.getChat(chatId) || this.call !== call || signal.aborted) { return 'chat_inactive'; }
		if (call.reviewing) { return 'confirmation_pending'; }
		const current = this.chat.currentTask(chatId);
		const sameCall = current?.callId === call.id;
		const live = sameCall && this.chat.canSteerLive(chatId);
		// A spoken follow-up often arrives after the previous reply has finished.
		const followUp = delivery === 'steer' && !sameCall;
		if (followUp) {
			const route = voiceFollowUp(this.chat.control(chatId, call.id, 'status'));
			if (route !== 'send') { return route; }
			delivery = route;
		}
		const target = sameCall && (delivery === 'steer' || (delivery === 'send' && live)) ? current : undefined;
		call.reviewing = true;
		try {
			if (call.confirmBeforeSend) {
				const choice = await vscode.window.showWarningMessage(target ? (live ? 'Guide the current voice task without interrupting it?' : 'Interrupt the current voice task and continue with this correction?') : `Send this request to Agent in “${this.chat.getChat(chatId)?.title}”?`, { modal: true, detail: prompt }, target ? 'Steer Agent' : 'Send to Agent');
				if (!choice || signal.aborted || this.call !== call) { return 'declined'; }
			}
			// A confirmation can outlive the original turn, even within the same call.
			if (!this.chat.getChat(chatId)) { return 'chat_inactive'; }
			const state = this.chat.control(chatId, call.id, 'status');
			if (followUp && state !== 'idle') { return 'task_changed'; }
			if (target) {
				if (state === 'needs_input') { return 'approval_required'; }
				if (state === 'stopping') { return 'task_stopping'; }
				if (state !== 'working' || this.chat.currentTask(chatId) !== target || (live && !this.chat.canSteerLive(chatId))) { return 'task_changed'; }
			}
			const status = target ? 'steering' : state === 'idle' ? 'submitted' : 'queued';
			// Keep speech distinct from slash commands even if restored from disk.
			const text = `[Voice] ${prompt}`;
			const active = () => !signal.aborted && this.call === call;
			const task: VoiceTask = { callId: call.id, delivery, progress: state => { if (active()) { progress(state); } } };
			if (!call.readReplies) {
				this.chat.submit(chatId, text, task, target);
				return status;
			}
			const reply = new Promise<VoiceReply>(resolve => {
				this.chat.submit(chatId, text, { ...task, onReply: answer => resolve(active() ? answer : undefined) }, target);
			});
			return { status, reply };
		} finally {
			call.reviewing = false;
		}
	}

	stop(message?: string): void {
		const call = this.call;
		if (!call) { return; }
		this.call = undefined;
		this.status.hide();
		this.publishState();
		this.recent = call.chatId && call.lines.length ? { chatId: call.chatId, lines: call.lines.splice(0) } : undefined;
		void vscode.commands.executeCommand('setContext', 'openCursor.liveActive', false);
		void vscode.commands.executeCommand('_openCursor.live.release', call.id).then(undefined, () => {
			void vscode.window.showWarningMessage('Could not reach the OpenCursor microphone service.');
		});
		call.session?.dispose();
		if (message) { void vscode.window.showWarningMessage(message); }
	}

	dispose(): void {
		this.stop();
		this.status.dispose();
		for (const registration of this.registrations) { registration.dispose(); }
	}
}
