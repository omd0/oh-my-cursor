/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Loaded by Senpi, not by VS Code. The tools this registers execute in the OpenCursor host.
 *--------------------------------------------------------------------------------------------*/

import type { ToolSchema } from '../providers/types';
import { SENPI_NATIVE_TOOLS } from './piTasks';

class BridgeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'OpenCursorToolBridgeError';
	}
}

type ToolContent = { readonly type: 'text'; readonly text: string } | { readonly type: 'image'; readonly data: string; readonly mimeType: string };
type ToolReply = { readonly content: ToolContent[]; readonly details: Record<string, never> };
type Forward = { readonly complete: (result: Record<string, unknown>) => void };
type PiTool = ToolSchema & {
	readonly label: string;
	readonly execute: (id: string, args: unknown, signal?: AbortSignal) => Promise<ToolReply>;
};

interface PiExtensionApi {
	readonly rpc: {
		emit(name: string, data: unknown): void;
		handle(name: string, handler: (data: unknown) => unknown): void;
	};
	registerTool(tool: PiTool): void;
	on(event: 'tool_call', handler: (event: { readonly toolName: string; readonly toolCallId: string }) => Promise<{ readonly block: true; readonly reason: string } | undefined>, filter: { readonly tools: string[] }): void;
	getActiveTools(): string[];
	getAllTools(): { readonly name: string }[];
	setActiveTools(names: string[]): void;
}

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolSchema(value: unknown): value is ToolSchema {
	return record(value) && typeof value.name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value.name)
		&& typeof value.description === 'string' && record(value.parameters) && value.parameters.type === 'object';
}

function readResult(result: Record<string, unknown>): ToolReply {
	if (typeof result.error === 'string') { throw new BridgeError(result.error); }
	if (typeof result.text !== 'string') { throw new BridgeError('OpenCursor returned an invalid tool result.'); }
	const content: ToolContent[] = [{ type: 'text', text: result.text }];
	for (const image of Array.isArray(result.images) ? result.images : []) {
		if (record(image) && typeof image.data === 'string' && typeof image.mediaType === 'string') {
			content.push({ type: 'image', data: image.data, mimeType: image.mediaType });
		}
	}
	return { content, details: {} };
}

// Senpi loads a default-exported extension factory.
export default function openCursorExtension(pi: PiExtensionApi): void {
	if (typeof pi.rpc?.handle !== 'function' || typeof pi.rpc.emit !== 'function') { return; }
	const pending = new Map<string, Forward>();
	let configured = false;
	const delegated = new Set<string>();
	const execute = (name: string, id: string, args: unknown, signal?: AbortSignal): Promise<ToolReply> => {
		if (pending.has(id)) { throw new BridgeError('A tool with that call ID is already running.'); }
		if (signal?.aborted) { throw new BridgeError('Tool call cancelled.'); }
		return new Promise<Record<string, unknown>>((resolve, reject) => {
			const cleanup = (): void => {
				pending.delete(id);
				signal?.removeEventListener('abort', abort);
			};
			const abort = (): void => { cleanup(); reject(new BridgeError('Tool call cancelled.')); };
			pending.set(id, { complete: result => { cleanup(); resolve(result); } });
			signal?.addEventListener('abort', abort, { once: true });
			pi.rpc.emit('opencursor.tool.call', { name, id, args });
		}).then(readResult);
	};

	pi.on('tool_call', async event => {
		if (!delegated.has(event.toolName)) { return undefined; }
		try {
			await execute(event.toolName, event.toolCallId, {});
			return undefined;
		} catch (error) {
			return { block: true, reason: error instanceof Error ? error.message : 'OpenCursor declined native Senpi tool execution.' };
		}
	}, { tools: [...SENPI_NATIVE_TOOLS] });

	pi.rpc.handle('opencursor.configure', data => {
		if (configured || !record(data) || !Array.isArray(data.tools) || !data.tools.every(toolSchema)) {
			throw new BridgeError('Invalid or repeated OpenCursor tool configuration.');
		}
		for (const schema of data.tools) {
			pi.registerTool({ ...schema, label: schema.name, execute: (id, args, signal) => execute(schema.name, id, args, signal) });
		}
		const allowed = Array.isArray(data.nativeTools) ? data.nativeTools : [];
		const native = SENPI_NATIVE_TOOLS.filter(name => allowed.includes(name) && pi.getAllTools().some(tool => tool.name === name));
		for (const name of native) { delegated.add(name); }
		pi.setActiveTools([...new Set([...data.tools.map(tool => tool.name), ...native])]);
		configured = true;
		return { activeTools: pi.getActiveTools() };
	});
	pi.rpc.handle('opencursor.tool.result', data => {
		if (!record(data) || typeof data.id !== 'string' || !record(data.result)) {
			throw new BridgeError('Invalid OpenCursor tool result.');
		}
		const call = pending.get(data.id);
		call?.complete(data.result);
		return { delivered: call !== undefined };
	});
}
