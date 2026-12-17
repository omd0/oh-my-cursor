/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { LIVE_SPEEDS, type LiveCallState } from '../../../src/shared/protocol';
import { Icon } from '../common/icons';
import { post } from './host';

function CallTimer({ startedAt }: { startedAt: number }): ReactElement {
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((now - startedAt) / 1000));
	return <span className="oc-live-time" role="timer">{Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, '0')}</span>;
}

export function LiveCall({ call }: { call: LiveCallState }): ReactElement {
	const [collapsed, setCollapsed] = useState(false);
	const transcript = useRef<HTMLDivElement>(null);
	const { session, chatId, startedAt, micMuted, speakerMuted, caption, speed } = call;
	const control = (action: 'mic' | 'speaker' | 'end' | 'transcript') => post({ type: 'liveControl', chatId, session, action });
	const mic = micMuted ? 'Unmute microphone' : 'Mute microphone';
	const speaker = speakerMuted ? 'Unmute speaker' : 'Mute speaker';
	const expand = collapsed ? 'Expand live captions' : 'Collapse live captions';
	const who = caption?.who ?? 'You';
	useLayoutEffect(() => {
		const el = transcript.current;
		if (el) { el.scrollTop = el.scrollHeight; }
	}, [caption?.text, collapsed]);

	return (
		<section className={'oc-live' + (collapsed ? ' is-collapsed' : '')} aria-label="Gemini Live call">
			<div className="oc-live-head">
				<button type="button" className="oc-live-who" disabled={!caption} title="Show recent call transcript" aria-label="Show recent call transcript" onClick={() => control('transcript')}>
					<Icon name={who === 'Gemini' ? 'sparkle' : micMuted ? 'micOff' : 'mic'} size={14} />
					<span>{startedAt ? who : 'Connecting…'}</span>
				</button>
				{startedAt ? <CallTimer startedAt={startedAt} /> : null}
				<div className="oc-live-controls">
					<button type="button" disabled={!startedAt} aria-pressed={micMuted} title={mic} aria-label={mic} onClick={() => control('mic')}>
						<Icon name={micMuted ? 'micOff' : 'mic'} />
					</button>
					<button type="button" disabled={!startedAt} aria-pressed={speakerMuted} title={speaker} aria-label={speaker} onClick={() => control('speaker')}>
						<Icon name={speakerMuted ? 'speakerOff' : 'speaker'} />
					</button>
					<label className="oc-live-speed" title={`Playback speed: ${speed}×`}>
						{speed === 1 ? <Icon name="gauge" /> : <span>{speed}×</span>}
						<Icon name="chevronDown" size={11} />
						<select aria-label="Playback speed" disabled={!startedAt} value={speed} onChange={e => post({ type: 'liveControl', chatId, session, action: 'speed', speed: Number(e.target.value) })}>
							{LIVE_SPEEDS.map(rate => <option key={rate} value={rate}>{rate}×</option>)}
						</select>
					</label>
					<button type="button" className="oc-live-collapse" aria-expanded={!collapsed} aria-label={expand} title={expand} onClick={() => setCollapsed(v => !v)}>
						<Icon name={collapsed ? 'chevronUp' : 'chevronDown'} size={14} />
					</button>
					<span className="oc-live-divider" />
					<button type="button" className="oc-live-end" aria-label="End voice call" onClick={() => control('end')}><Icon name="x" size={14} />End</button>
				</div>
			</div>
			{!collapsed ? (
				<div className="oc-live-caption" ref={transcript} role="status" aria-atomic="false">
					{caption ? <bdi dir="auto">{caption.text}</bdi> : startedAt ? <span>{micMuted ? 'Microphone muted' : 'Listening…'}</span> : null}
				</div>
			) : null}
		</section>
	);
}
