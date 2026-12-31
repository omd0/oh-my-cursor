/* OpenCursor. MIT License. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import type { Chat, SubagentTask } from '../../../src/shared/protocol';
import { Icon } from '../common/icons';
import { Overview, WorkerContext } from './subagents';
import { WorkerDetail } from './workerDetail';
import './workspace.css';

export function Workspace({ chat, canSteer, children }: { chat: Chat; canSteer: boolean; children: ReactNode }): ReactElement {
	const [pane, setPane] = useState<{ chatId: string; id?: string }>();
	const opener = useRef<HTMLElement | null>(null);
	const tasks = useMemo(() => {
		const index = new Map<string, SubagentTask>();
		for (const message of chat.messages) {
			if (message.role !== 'assistant') { continue; }
			for (const part of message.parts) {
				if (part.type === 'tool' && part.launches) {
					for (const task of part.launches) { index.set(task.id, task); }
				}
			}
		}
		for (const task of chat.subagents ?? []) {
			const launch = index.get(task.id);
			index.set(task.id, task.title === task.id && launch ? { ...task, title: launch.title } : task);
		}
		return index;
	}, [chat.messages, chat.subagents]);
	const connected = useMemo(() => new Set(chat.subagentsLive ? chat.subagents?.map(task => task.id) : []), [chat.subagentsLive, chat.subagents]);
	const visible = pane?.chatId === chat.id && tasks.size > 0;
	const task = visible && pane?.id ? tasks.get(pane.id) : undefined;
	const open = (id?: string) => {
		if (!visible) { opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; }
		setPane({ chatId: chat.id, id });
	};
	const close = () => {
		setPane(undefined);
		requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
	};
	useEffect(() => { setPane(undefined); }, [chat.id]);
	return <WorkerContext.Provider value={{ chatId: chat.id, tasks, connected, selected: task?.id, open }}>
		{children}
		{visible && <AuxiliaryPanel title={task?.title ?? 'Subagents'} onClose={close} back={task ? () => open() : undefined}>
			{task ? <WorkerDetail key={task.id} chatId={chat.id} task={task} live={connected.has(task.id)} canSteer={canSteer} /> : <Overview />}
		</AuxiliaryPanel>}
	</WorkerContext.Provider>;
}

function AuxiliaryPanel({ title, onClose, back, children }: { title: string; onClose: () => void; back?: () => void; children: ReactNode }): ReactElement {
	const [width, setWidth] = useState(360);
	const [full, setFull] = useState(false);
	const panel = useRef<HTMLElement>(null);
	const resize = (value: number) => setWidth(Math.max(280, Math.min(value, window.innerWidth - 664, 720)));
	useLayoutEffect(() => { panel.current?.focus({ preventScroll: true }); }, [title]);
	useEffect(() => {
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) { return; }
			event.preventDefault();
			if (full) { setFull(false); } else { (back ?? onClose)(); }
		};
		window.addEventListener('keydown', escape, true);
		return () => window.removeEventListener('keydown', escape, true);
	}, [full, back, onClose]);
	return <aside className={'oc-aux' + (full ? ' is-full' : '')} aria-label={title} ref={panel} tabIndex={-1} style={{ width }}>
		<div role="separator" aria-label="Resize panel" aria-orientation="vertical" tabIndex={0} className="oc-sash" aria-valuenow={width} aria-valuemin={280} aria-valuemax={720}
			onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
			onPointerMove={e => { if (e.currentTarget.hasPointerCapture(e.pointerId)) { resize(window.innerWidth - e.clientX); } }}
			onKeyDown={e => { if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') { e.preventDefault(); resize(width + (e.key === 'ArrowLeft' ? 24 : -24)); } }} />
		<header>
			<button className="oc-iconbtn" type="button" onClick={back ?? onClose} aria-label={back ? 'All subagents' : 'Back to chat'}><Icon name="arrowLeft" /></button>
			<strong title={title}>{title}</strong>
			<button type="button" className="oc-btn is-sm is-ghost oc-expand" onClick={() => setFull(!full)}>{full ? 'Split view' : 'Full view'}</button>
			<button type="button" className="oc-iconbtn" onClick={onClose} aria-label="Close panel"><Icon name="x" /></button>
		</header>
		{children}
	</aside>;
}
