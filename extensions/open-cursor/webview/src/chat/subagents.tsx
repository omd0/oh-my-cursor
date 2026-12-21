/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Native Senpi task status and controls in the active chat's dock.
 *--------------------------------------------------------------------------------------------*/

import { useState, type ReactElement } from 'react';
import { isActiveSubagent, type SubagentStatus, type SubagentTask } from '../../../src/shared/protocol';
import { Icon } from '../common/icons';
import { post } from './host';

const STATUS: Readonly<Record<SubagentStatus, string>> = {
	pending: 'Queued', running: 'Running', paused: 'Paused', completed: 'Done', error: 'Failed',
	cancelled: 'Cancelled', interrupted: 'Interrupted', lost: 'Lost', unknown: 'Unknown',
};

export function SubagentsTray({ chatId, tasks, live, canSteer }: {
	readonly chatId: string;
	readonly tasks: readonly SubagentTask[];
	readonly live: boolean;
	readonly canSteer: boolean;
}): ReactElement {
	const [open, setOpen] = useState(false);
	const active = tasks.filter(task => isActiveSubagent(task.status));
	const count = live && active.length ? `${active.length} active` : `${tasks.length} ${tasks.length === 1 ? 'task' : 'tasks'}`;
	return (
		<div className="oc-tray oc-subagents">
			<button type="button" className="oc-tray-head" onClick={() => setOpen(!open)} aria-expanded={open}>
				<Icon name="chevronRight" size={12} className={'oc-chev' + (open ? ' is-open' : '')} />
				<span className="oc-tray-title">Subagents</span>
				<span className="oc-count" aria-live="polite">{count}</span>
				{!open && live && active[0] ? <span className="oc-tray-current">{active[0].title}</span> : null}
			</button>
			{open ? (
				<ul className="oc-todo-list" aria-label="Senpi subagents">
					{tasks.map(task => {
						const canAct = live && isActiveSubagent(task.status);
						const action = (verb: 'steer' | 'cancel'): void => post({ type: 'subagentAction', chatId, taskId: task.id, action: verb });
						return (
							<li className="oc-subagent" key={task.id}>
								<div className="oc-subagent-line">
									<span className="oc-subagent-title" title={task.title}>{task.title}</span>
									<span className="oc-count">{!live && isActiveSubagent(task.status) ? `Last seen: ${STATUS[task.status].toLowerCase()}` : STATUS[task.status]}</span>
								</div>
								{task.result ? <details className="oc-subagent-result"><summary>Result</summary><div>{task.result}</div></details> : null}
								{canAct ? (
									<div className="oc-subagent-actions">
										{canSteer ? <button type="button" className="oc-btn is-sm is-ghost" onClick={() => action('steer')} aria-label={`Steer ${task.title}`}>Steer…</button> : null}
										<button type="button" className="oc-btn is-sm is-ghost" onClick={() => action('cancel')} aria-label={`Cancel ${task.title}`}>Cancel agent…</button>
									</div>
								) : null}
							</li>
						);
					})}
				</ul>
			) : null}
		</div>
	);
}
