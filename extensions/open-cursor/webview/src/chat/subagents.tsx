/* OpenCursor. MIT License. */
import { createContext, useContext, useState, type ReactElement } from 'react';
import { isActiveSubagent, type SubagentStatus, type SubagentTask, type ToolPart } from '../../../src/shared/protocol';
import { Icon } from '../common/icons';
import { post } from './host';

interface Workers {
	chatId: string;
	tasks: ReadonlyMap<string, SubagentTask>;
	connected: ReadonlySet<string>;
	selected?: string;
	open: (id?: string) => void;
}
export const WorkerContext = createContext<Workers | null>(null);
function useWorkers(): Workers {
	const value = useContext(WorkerContext);
	if (!value) { throw new Error('Missing worker workspace'); }
	return value;
}
const labels: Record<SubagentStatus, string> = {
	pending: 'Queued', running: 'Working', paused: 'Paused', completed: 'Completed', error: 'Failed',
	cancelled: 'Cancelled', interrupted: 'Interrupted', lost: 'Lost', unknown: 'Unknown',
};
export function status(task: SubagentTask, live: boolean): string {
	const label = task.needsInput ? 'Needs attention' : labels[task.status];
	return !live && isActiveSubagent(task.status) ? `Last seen: ${label.toLowerCase()}` : label;
}
function WorkerRow({ task }: { task: SubagentTask }): ReactElement {
	const { chatId, selected, open, connected } = useWorkers();
	const live = connected.has(task.id);
	const active = live && isActiveSubagent(task.status);
	const state = task.needsInput ? 'paused' : !live && isActiveSubagent(task.status) ? 'offline' : task.status;
	const caption = [task.agentType, active && task.activity || status(task, live)].filter(Boolean).join(' · ');
	return <div className="oc-worker" data-state={state}>
		<button className="oc-worker-link" type="button" onClick={() => open(task.id)} aria-current={selected === task.id} title={`${task.title} — ${status(task, live)}`}>
			<span className="oc-worker-mark" aria-label={status(task, live)} role="img">
				{state === 'completed' ? <Icon name="check" size={14} /> : state === 'paused' ? '!' : ['error', 'lost', 'interrupted'].includes(state) ? <Icon name="x" size={14} /> : state === 'cancelled' ? '⊘' : <i />}
			</span>
			<span className="oc-worker-copy"><span>{task.title}</span><small>{caption}</small></span>
			{active ? null : <Icon name="chevronRight" size={13} />}
		</button>
		{active ? <button type="button" className="oc-iconbtn" title="Cancel subagent…" aria-label={`Cancel ${task.title}`} onClick={() => post({ type: 'subagentAction', chatId, taskId: task.id, action: 'cancel' })}><span className="oc-worker-stop" /></button> : null}
	</div>;
}
export function Delegations({ tools }: { tools: ToolPart[] }): ReactElement {
	const { tasks } = useWorkers();
	const launches = new Map(tools.flatMap(t => t.launches ?? []).map(t => [t.id, tasks.get(t.id) ?? t]));
	const rows = [...launches.values()].map(task => <WorkerRow key={task.id} task={task} />);
	if (rows.length === 1) { return <div className="oc-single-worker">{rows}</div>; }
	return <details className="oc-launches">
		<summary><Icon name="chevronRight" size={13} />{tools.some(t => t.status === 'running') ? 'Starting' : 'Started'} {rows.length} subagents</summary>
		<div>{rows}</div>
	</details>;
}
const groups = ['Needs attention', 'Working', 'Disconnected', 'Completed', 'Cancelled'];
function section(t: SubagentTask, live: boolean): string {
	if (isActiveSubagent(t.status)) { return !live ? 'Disconnected' : t.needsInput ? 'Needs attention' : 'Working'; }
	return t.status === 'completed' || t.status === 'cancelled' ? labels[t.status] : 'Needs attention';
}
export function SubagentsTray(): ReactElement | null {
	const { tasks, connected, open } = useWorkers();
	if (!tasks.size) { return null; }
	const all = [...tasks.values()];
	const count = (group: string) => all.filter(t => section(t, connected.has(t.id)) === group).length;
	const attention = count('Needs attention'), active = count('Working'), done = count('Completed');
	const summary = [attention && `${attention} ${attention === 1 ? 'needs' : 'need'} attention`, active && `${active} active`, done && `${done} done`].filter(Boolean).join(' · ');
	return <div className="oc-tray oc-workers-bar"><button type="button" className="oc-tray-head" onClick={() => open()}>
		<span className="oc-tray-title">Subagents</span><span className="oc-tray-current" aria-live="polite">{summary || `${tasks.size} total`}</span><Icon name="chevronRight" size={13} />
	</button></div>;
}
function Branch({ task, childrenById }: { task: SubagentTask; childrenById: Map<string, SubagentTask[]> }): ReactElement {
	const children = childrenById.get(task.id);
	return <><WorkerRow task={task} />{children && <details className="oc-launches"><summary><Icon name="chevronRight" size={12} />{children.length} delegated</summary>
		<div>{children.map(child => <Branch key={child.id} task={child} childrenById={childrenById} />)}</div></details>}</>;
}
export function Overview(): ReactElement {
	const { tasks, connected } = useWorkers();
	const [more, setMore] = useState<string[]>([]);
	const children = new Map<string, SubagentTask[]>();
	const roots: SubagentTask[] = [];
	for (const task of tasks.values()) {
		const seen = new Set([task.id]);
		let parent = task.parentTaskId;
		while (parent && tasks.has(parent) && !seen.has(parent)) { seen.add(parent); parent = tasks.get(parent)?.parentTaskId; }
		if (!task.parentTaskId || !tasks.has(task.parentTaskId) || (parent && seen.has(parent))) { roots.push(task); }
		else {
			const list = children.get(task.parentTaskId) ?? [];
			list.push(task);
			children.set(task.parentTaskId, list);
		}
	}
	return <div className="oc-worker-scroll">{groups.map(group => {
		const list = roots.filter(t => section(t, connected.has(t.id)) === group);
		if (!list.length) { return null; }
		const expanded = more.includes(group);
		return <section key={group}><h3>{group} <span>{list.length}</span></h3>
			{(expanded ? list : list.slice(0, 8)).map(task => <Branch key={task.id} task={task} childrenById={children} />)}
			{list.length > 8 && <button type="button" className="oc-btn is-ghost" onClick={() => setMore(expanded ? more.filter(g => g !== group) : [...more, group])}>{expanded ? 'Show less' : `Show ${list.length - 8} more`}</button>}
		</section>;
	})}</div>;
}
