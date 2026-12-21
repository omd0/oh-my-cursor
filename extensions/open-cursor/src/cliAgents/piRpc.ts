/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Pi/Senpi's JSONL request, response and event transport over a private stdio connection.
 *--------------------------------------------------------------------------------------------*/

import { parseJson, spawnCli, str } from './util';

export class PiRpcError extends Error {
	constructor(readonly command: string, message: string, readonly code?: string) {
		super(message);
		this.name = 'PiRpcError';
	}
}

type Frame = Record<string, unknown>;

type PendingRequest = {
	readonly command: string;
	readonly resolve: (data: unknown) => void;
	readonly reject: (error: PiRpcError) => void;
	readonly deadline: NodeJS.Timeout;
};

export class PiRpc {
	private readonly process: ReturnType<typeof spawnCli>;
	private readonly pending = new Map<string, PendingRequest>();
	private readonly listeners = new Set<(event: Frame) => void>();
	private next = 0;
	private closed: string | undefined;
	readonly exited: Promise<string>;

	constructor(binary: string, args: string[], options: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly signal: AbortSignal;
		readonly rawLog?: (line: string) => void;
	}) {
		this.process = spawnCli(binary, ['--mode', 'rpc', ...args], {
			cwd: options.cwd,
			env: options.env,
			signal: options.signal,
			stdin: 'keep-open',
			onLine: line => {
				options.rawLog?.(line);
				this.receive(line);
			},
		});
		this.exited = this.process.exited.then(({ code, signal, spawnError }) => {
			const reason = spawnError ?? (this.process.stderr().trim().slice(-1200) || `Pi RPC exited (${signal ?? code ?? 'unknown status'}).`);
			this.closed = reason;
			for (const [id, pending] of this.pending) {
				this.forget(id, pending);
				pending.reject(new PiRpcError(pending.command, reason));
			}
			this.listeners.clear();
			return reason;
		});
	}

	request(command: string, fields: Frame = {}, timeoutMs = 15_000): Promise<unknown> {
		const stdin = this.process.child.stdin;
		if (this.closed || !stdin?.writable) {
			return Promise.reject(new PiRpcError(command, this.closed ?? 'Pi RPC input is closed.'));
		}
		const id = `oc-${++this.next}`;
		const line = JSON.stringify({ ...fields, id, type: command });
		if (line.length > 16_777_216) {
			return Promise.reject(new PiRpcError(command, 'Pi RPC request exceeds the frame limit.'));
		}
		return new Promise((resolve, reject) => {
			const fail = (message: string): void => {
				const pending = this.pending.get(id);
				if (pending) {
					this.forget(id, pending);
					reject(new PiRpcError(command, message));
				}
			};
			const deadline = setTimeout(() => fail(`Pi did not answer ${command}.`), timeoutMs);
			this.pending.set(id, { command, resolve, reject, deadline });
			stdin.write(`${line}\n`, error => { if (error) { fail(error.message); } });
		});
	}

	onEvent(listener: (event: Frame) => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	close(): void {
		this.process.child.stdin?.end();
		this.process.kill();
	}

	private receive(line: string): void {
		const frame = parseJson(line);
		if (!frame || typeof frame.type !== 'string') { return; }
		if (frame.type !== 'response') {
			for (const listener of this.listeners) { listener(frame); }
			return;
		}
		const id = str(frame.id);
		const pending = id === undefined ? undefined : this.pending.get(id);
		if (id === undefined || !pending || frame.command !== pending.command) { return; }
		this.forget(id, pending);
		if (frame.success === true) {
			pending.resolve(frame.data);
		} else {
			pending.reject(new PiRpcError(pending.command, str(frame.error) ?? `Pi rejected ${pending.command}.`, str(frame.errorCode)));
		}
	}

	private forget(id: string, pending: PendingRequest): void {
		this.pending.delete(id);
		clearTimeout(pending.deadline);
	}
}
