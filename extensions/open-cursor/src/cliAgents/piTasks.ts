/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Senpi/OmO subagent snapshots and commands, scoped to the connected parent session.
 *--------------------------------------------------------------------------------------------*/

import { isActiveSubagent, type SubagentTask, type SubagentStatus } from '../shared/protocol';
import type { PiRpc } from './piRpc';
import { rec, str } from './util';

export const SENPI_TASK_TOOLS = ['task', 'task_output', 'task_send', 'task_cancel'] as const;
export const SENPI_EXECUTION_TOOLS = ['eval', 'bash', 'bash_output', 'bash_input', 'bash_resize', 'kill_bash'] as const;
export const SENPI_NATIVE_TOOLS = [...SENPI_TASK_TOOLS, ...SENPI_EXECUTION_TOOLS];
const STATUSES: readonly SubagentStatus[] = ['pending', 'running', 'paused', 'completed', 'error', 'cancelled', 'interrupted', 'lost'];

export type SubagentCommand =
	| { readonly action: 'steer'; readonly taskId: string; readonly text: string }
	| { readonly action: 'transcript'; readonly taskId: string }
	| { readonly action: 'cancel'; readonly taskId: string };
export type SubagentControl = (command: SubagentCommand) => Promise<string | undefined>;
export interface CliSubagentHost {
	canDelegate(): boolean;
	update(tasks: readonly SubagentTask[]): void;
	setControl(control: SubagentControl | undefined): void;
}

function snapshot(data: unknown): { parent: string; tasks: SubagentTask[] } | undefined {
	const value = rec(data);
	const parent = str(value?.parent_session_id);
	if (!parent || !Array.isArray(value?.tasks)) { return undefined; }
	return { parent, tasks: normalizeTasks(value.tasks) };
}

/** Only structured task tool results establish a launch relationship. */
export function taskLaunches(details: unknown): SubagentTask[] {
	const items = rec(details)?.items;
	return normalizeTasks(Array.isArray(items) ? items : [details]);
}

function normalizeTasks(items: unknown[]): SubagentTask[] {
	const tasks = new Map<string, SubagentTask>();
	for (const item of items.slice(0, 256)) {
		const raw = rec(item);
		const id = str(raw?.task_id);
		const status = STATUSES.find(s => s === raw?.status) ?? 'unknown';
		if (!id || id.length > 256) { continue; }
		const title = str(raw?.task_summary) || str(raw?.name) || str(raw?.description) || 'Subagent';
		const result = str(raw?.final_response) || str(raw?.error_message) || str(raw?.failure_reason);
		const progress = rec(raw?.live_progress);
		const attention = str(rec(raw?.awaiting_input)?.explanation);
		const activity = attention || str(progress?.current_tool) || str(progress?.last_assistant_line) || str(progress?.activity);
		tasks.set(id, {
			id, title: title.slice(0, 180), status, result: result?.slice(0, 6000),
			activity: activity?.slice(0, 400), needsInput: attention ? true : undefined,
			agentType: (str(raw?.category) || str(raw?.agent_type) || str(raw?.subagent_type))?.slice(0, 80),
			parentTaskId: str(raw?.parent_task_id)?.slice(0, 256),
		});
	}
	return [...tasks.values()];
}

export class PiTasks {
	private parent: string | undefined;
	private latest: ReturnType<typeof snapshot>;
	private tasks: readonly SubagentTask[] = [];
	private enabled = false;
	private disposed = false;

	constructor(private readonly rpc: PiRpc, private readonly host: CliSubagentHost | undefined) {}

	get active(): boolean { return this.enabled && this.tasks.some(task => isActiveSubagent(task.status)); }

	bind(parent: string | undefined, enabled: boolean): void {
		this.parent = parent;
		this.enabled = enabled;
		this.publish();
	}

	receive(data: unknown): void {
		const next = snapshot(data);
		if (!next || (this.parent && next.parent !== this.parent)) { return; }
		this.latest = next;
		this.publish();
	}

	close(): void {
		this.disposed = true;
		this.host?.setControl(undefined);
	}

	private publish(): void {
		if (!this.latest || this.latest.parent !== this.parent || this.disposed) { return; }
		this.tasks = this.latest.tasks;
		this.host?.update(this.tasks);
		if (this.enabled) { this.host?.setControl(this.control); }
	}

	private readonly control: SubagentControl = async command => {
		if (command.action === 'transcript') {
			const parent = this.parent;
			const available = () => !this.disposed && this.enabled && parent && this.parent === parent && this.tasks.some(t => t.id === command.taskId);
			if (!available()) { throw new Error('Subagent is not connected.'); }
			const reply = rec(await this.rpc.request('extension_request', { name: 'omo.task.output', data: { task_id: command.taskId, mode: 'full' } }));
			const record = rec(reply?.snapshot);
			if (!available() || reply?.kind !== 'transcript' || record?.task_id !== command.taskId || record.parent_session_id !== parent || typeof reply.transcript !== 'string') {
				throw new Error('No transcript available for this task.');
			}
			const clipped = reply.truncated || reply.transcript.length > 30000;
			return (clipped ? '[Partial transcript]\n' : '') + reply.transcript.slice(-30000);
		}
		if (this.disposed || !this.enabled || !this.tasks.some(t => t.id === command.taskId && isActiveSubagent(t.status))) {
			throw new Error('This subagent is no longer active on this Senpi connection.');
		}
		const cancel = command.action === 'cancel';
		if (!cancel && !this.host?.canDelegate()) { throw new Error('Steering Senpi subagents requires Full access. You can still cancel this subagent.'); }
		const name = cancel ? 'omo.task.cancel' : 'omo.task.send';
		const data = cancel ? { task_id: command.taskId } : { to: command.taskId, message: command.text };
		const result = rec(await this.rpc.request('extension_request', { name, data }));
		const kind = result?.kind;
		if (cancel ? kind === 'cancelled' : kind === 'steered') { return undefined; }
		if (kind === 'cancel_pending') { return str(result?.reason) ?? 'Cancel requested. Senpi is waiting for the subagent to reconnect.'; }
		if (kind === 'revived') { return 'Senpi resumed the subagent to deliver your instruction.'; }
		if (kind === 'noop' || kind === 'released') { return str(result?.reason) ?? 'The subagent had already finished.'; }
		if (kind === 'held' || kind === 'queued') { return str(result?.reason) ?? 'Instruction queued by Senpi.'; }
		throw new Error(str(result?.reason) ?? 'Senpi did not complete the requested action.');
	};
}
