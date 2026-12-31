/* OpenCursor. MIT License. */
import type { ReactElement } from 'react';
import { Icon } from '../common/icons';

// Also compact requests saved by earlier builds. The marker stays in the stored text
// so a spoken slash command cannot become an editor command after a reload.
export function VoiceText({ text }: { text: string }): ReactElement {
	const marker = /^(?:\[Voice\]|Voice request:|Voice correction: Continue the interrupted task with this change:)\s+/i.exec(text);
	if (!marker) { return <>{text}</>; }
	return <><span className="oc-voice-tag" title="Voice input"><Icon name="mic" size={11} />Voice</span>{text.slice(marker[0].length)}</>;
}
