/* OpenCursor. MIT License. */
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { isActiveSubagent, type SubagentTask } from '../../../src/shared/protocol';
import { onHostMessage, post } from './host';
import { status } from './subagents';

let serial = 0;
function useRequest(chatId: string, taskId: string, action: 'transcript' | 'steer') {
	const [response, setResponse] = useState<{ text?: string; error?: string }>({});
	const [pending, setPending] = useState(false);
	const cancel = useRef<(() => void) | undefined>(undefined);
	useEffect(() => () => cancel.current?.(), []);
	const request = (text?: string, accepted?: () => void) => {
		cancel.current?.();
		const requestId = `worker-${++serial}`;
		setPending(true);
		const off = onHostMessage(m => {
			if (m.type !== 'subagentReply' || m.chatId !== chatId || m.taskId !== taskId || m.requestId !== requestId) { return; }
			cancel.current?.();
			setPending(false);
			setResponse({ text: m.text, error: m.error });
			if (!m.error) { accepted?.(); }
		});
		const timer = setTimeout(() => {
			off();
			setPending(false);
			setResponse({ error: action === 'steer' ? 'Delivery unconfirmed.' : 'Transcript request timed out.' });
		}, 30000);
		cancel.current = () => { clearTimeout(timer); off(); };
		post({ type: 'subagentAction', chatId, taskId, action, requestId, text });
	};
	return { ...response, request, pending };
}

export function WorkerDetail({ chatId, task, live, canSteer }: { chatId: string; task: SubagentTask; live: boolean; canSteer: boolean }): ReactElement {
	const [draft, setDraft] = useState('');
	const transcript = useRequest(chatId, task.id, 'transcript');
	const steer = useRequest(chatId, task.id, 'steer');
	const active = live && isActiveSubagent(task.status);
	const scroll = useRef<HTMLDivElement>(null);
	const [away, setAway] = useState(false);
	const submit = () => {
		if (active && canSteer && !steer.pending && draft.trim()) { steer.request(draft.trim(), () => setDraft('')); }
	};
	return <>
		<div className="oc-worker-scroll oc-worker-detail" ref={scroll} onScroll={e => {
			const el = e.currentTarget;
			setAway(el.scrollHeight - el.scrollTop - el.clientHeight > 60);
		}}>
			<h3>{[status(task, live), task.agentType].filter(Boolean).join(' · ')}
				{active && <button type="button" className="oc-btn is-sm is-ghost" onClick={() => post({ type: 'subagentAction', chatId, taskId: task.id, action: 'cancel' })}>Cancel agent…</button>}
			</h3>
			<strong>{task.title}</strong>
			{task.activity && <p aria-live="polite">{task.activity}</p>}
			{(live || transcript.text) && <><h3>Transcript {live && <button className="oc-btn is-sm" type="button" disabled={transcript.pending} onClick={() => transcript.request()}>{transcript.pending ? 'Loading…' : transcript.text !== undefined ? 'Refresh' : 'Load transcript'}</button>}</h3>
				{transcript.error && <p role="alert">{transcript.error}</p>}
				{transcript.text !== undefined && <pre>{transcript.text || 'No activity recorded yet.'}</pre>}
			</>}
			{task.result && <><h3>Result</h3><pre>{task.result}</pre></>}
		</div>
		{away && <button type="button" className="oc-btn is-ghost" onClick={() => scroll.current?.scrollTo(0, scroll.current.scrollHeight)}>Jump to bottom</button>}
		{active && canSteer ? <form className="oc-child-form" onSubmit={e => { e.preventDefault(); submit(); }}>
			<textarea rows={2} maxLength={32000} readOnly={steer.pending} aria-label={`Message ${task.title}`} placeholder="Message subagent…" value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
				if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
			}} />
			<footer><span role="status">{steer.pending ? 'Sending…' : steer.error || steer.text || 'Guidance for this subagent only'}</span><button type="submit" className="oc-btn is-sm is-primary" disabled={!draft.trim() || steer.pending}>Send</button></footer>
		</form> : <div className="oc-child-note">{active ? 'Steering requires Full access in Agent or Debug mode.' : isActiveSubagent(task.status) ? 'Disconnected. Showing last known activity.' : 'Read-only task details'}</div>}
	</>;
}
