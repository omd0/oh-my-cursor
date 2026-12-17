/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import { mainWindow } from '../../../../base/browser/window.js';
import { decodeBase64 } from '../../../../base/common/buffer.js';
import { DisposableStore, toDisposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { MicCaptureService } from '../../chat/browser/voiceClient/micCaptureService.js';

// Match the workbench's RMS voice meter, with a noise floor for quiet rooms.
function voiceLevel(analyser: AnalyserNode | undefined, samples: Uint8Array<ArrayBuffer>): number {
	if (!analyser) { return 0; }
	analyser.getByteTimeDomainData(samples);
	let sum = 0;
	for (const sample of samples) {
		const value = (sample - 128) / 128;
		sum += value * value;
	}
	const rms = Math.sqrt(sum / samples.length);
	return Math.round(100 * Math.min(1, Math.max(0, rms - 0.01) * 5)) / 100;
}

// Webviews don't have media permission. Keep capture, consent and playback in
// the workbench, and the key and Gemini connection in the extension host.
class LiveAudio {
	private readonly resources = new DisposableStore();
	private readonly sources = new Map<AudioBufferSourceNode, { start: number; offset: number }>();
	private output?: AudioContext;
	private playbackMeter?: AnalyserNode;
	private nextStart = 0;
	private speed = 1;

	constructor(readonly id: string, private readonly commands: ICommandService) { }

	async start(instantiation: IInstantiationService): Promise<boolean> {
		const mic = this.resources.add(instantiation.createInstance(MicCaptureService));
		mic.prepare(mainWindow);
		await mic.pttDown(this.id);
		if (this.resources.isDisposed || !mic.isCapturing) { return false; }

		const output = this.output = new mainWindow.AudioContext({ sampleRate: 24000 });
		this.resources.add(toDisposable(() => { void output.close(); }));
		await output.resume();
		if (this.resources.isDisposed) { return false; }

		const playback = this.playbackMeter = output.createAnalyser();
		playback.fftSize = 512;
		playback.connect(output.destination);
		this.resources.add(toDisposable(() => playback.disconnect()));

		const track = mic.mediaStream?.getAudioTracks()[0];
		if (!track || track.readyState === 'ended') { return false; }
		const lost = () => {
			if (active !== this) { return; }
			this.dispose();
			void this.commands.executeCommand('_openCursor.live.lost', this.id);
		};
		track.addEventListener('ended', lost);
		this.resources.add(toDisposable(() => track.removeEventListener('ended', lost)));

		// A crashed or reloaded extension host must not leave a microphone open.
		let lastAck = Date.now();
		const watchdog = mainWindow.setInterval(() => {
			if (Date.now() - lastAck > 5000) { lost(); }
		}, 1000);
		this.resources.add(toDisposable(() => mainWindow.clearInterval(watchdog)));
		const waveform = new Uint8Array(256);
		const levels = mainWindow.setInterval(() => {
			const input = voiceLevel(mic.analyserNode, waveform);
			const speaker = this.sources.size ? voiceLevel(playback, waveform) : 0;
			void this.commands.executeCommand('_openCursor.live.levels', this.id, input, speaker).then(undefined, lost);
		}, 50);
		this.resources.add(toDisposable(() => mainWindow.clearInterval(levels)));
		this.resources.add(mic.onPttAudioChunk(chunk => {
			void this.commands.executeCommand<boolean>('_openCursor.live.input', this.id, chunk).then(ok => {
				if (ok) { lastAck = Date.now(); }
				else { lost(); }
			}, lost);
		}));
		return true;
	}

	play(audio: string | null): void {
		const output = this.output;
		if (!output || this.resources.isDisposed) { return; }
		if (audio === null) {
			this.interrupt();
			return;
		}
		const bytes = decodeBase64(audio).buffer;
		if (!bytes.byteLength || bytes.byteLength % 2) { return; }
		const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const buffer = output.createBuffer(1, bytes.byteLength / 2, 24000);
		const channel = buffer.getChannelData(0);
		for (let i = 0; i < channel.length; i++) {
			channel[i] = samples.getInt16(i * 2, true) / 32768;
		}
		this.schedule(output, buffer, 0);
	}

	private schedule(output: AudioContext, buffer: AudioBuffer, offset: number): void {
		const source = output.createBufferSource();
		source.buffer = buffer;
		source.playbackRate.value = this.speed;
		source.connect(this.playbackMeter ?? output.destination);
		const start = Math.max(output.currentTime, this.nextStart);
		this.sources.set(source, { start, offset });
		source.onended = () => {
			source.disconnect();
			this.sources.delete(source);
		};
		source.start(start, offset);
		this.nextStart = start + (buffer.duration - offset) / this.speed;
	}

	setSpeed(speed: number): boolean {
		const output = this.output;
		if (!output || !Number.isFinite(speed) || speed < 0.75 || speed > 2) { return false; }
		if (this.speed === speed) { return true; }
		// Already scheduled start times are absolute. Re-queue only the unplayed
		// samples at the new rate, or adjacent packets would overlap or leave gaps.
		const now = output.currentTime;
		const queued = Array.from(this.sources, ([source, { start, offset }]) => ({
			buffer: source.buffer,
			offset: offset + Math.max(0, now - start) * this.speed,
		}));
		this.interrupt();
		this.speed = speed;
		for (const chunk of queued) {
			if (chunk.buffer && chunk.offset < chunk.buffer.duration) {
				this.schedule(output, chunk.buffer, chunk.offset);
			}
		}
		return true;
	}

	private interrupt(): void {
		for (const source of this.sources.keys()) {
			source.stop();
			source.disconnect();
		}
		this.sources.clear();
		this.nextStart = 0;
	}

	dispose(): void {
		if (active === this) { active = undefined; }
		this.interrupt();
		this.resources.dispose();
	}
}

let active: LiveAudio | undefined;

CommandsRegistry.registerCommand('_openCursor.live.capture', async (accessor, id: string, confirmBeforeSend: boolean, readReplies: boolean) => {
	if (active || typeof id !== 'string' || !id) { return false; }
	const instantiation = accessor.get(IInstantiationService);
	const commands = accessor.get(ICommandService);
	const dialogs = accessor.get(IDialogService);
	const call = active = new LiveAudio(id, commands);
	let started = false;
	try {
		if (!await commands.executeCommand<boolean>('_openCursor.live.input', id)) { return false; }
		const { confirmed } = await dialogs.confirm({
			message: localize('openCursor.live.confirm', "Start Gemini Live?"),
			detail: [
				readReplies
					? localize('openCursor.live.readReplies', "Google receives your microphone audio, voice task status and final replies so Gemini Live can read them aloud.")
					: localize('openCursor.live.microphone', "Google receives your microphone audio and voice task status, but not Agent replies."),
				confirmBeforeSend
					? localize('openCursor.live.review', "You'll review each voice message before Gemini sends it to Agent in the current chat.")
					: localize('openCursor.live.automatic', "When you ask Gemini to type in chat or do coding work, it sends your message directly to Agent without asking you first."),
				localize('openCursor.live.end', "Use the controls above the chat input to mute, change playback speed or hang up. Switching or hiding this chat ends the call, not the Agent task."),
			].join('\n\n'),
			primaryButton: localize('openCursor.live.start', "Start Voice Chat"),
		});
		if (!confirmed || active !== call) { return false; }
		started = await call.start(instantiation);
		return started;
	} finally {
		if (!started) { call.dispose(); }
	}
});

CommandsRegistry.registerCommand('_openCursor.live.play', (_accessor, id: string, audio: string | null) => {
	if (active && active.id === id) { active.play(audio); }
});

CommandsRegistry.registerCommand('_openCursor.live.speed', (_accessor, id: string, speed: number) => {
	return active?.id === id && active.setSpeed(speed);
});

CommandsRegistry.registerCommand('_openCursor.live.release', (_accessor, id: string) => {
	if (active && active.id === id) { active.dispose(); }
});
