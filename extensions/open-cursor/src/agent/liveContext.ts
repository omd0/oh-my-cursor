import type { Chat, ChatMessage } from '../shared/protocol';

const TOKEN_BUDGET = 2048;

function estimatedTokens(text: string): number {
	return Math.ceil(text.length / 3) + (text.match(/[^\x00-\x7f]/g)?.length ?? 0);
}

function recentText(message: ChatMessage): string {
	const limit = TOKEN_BUDGET * 3;
	if (message.role === 'user') { return message.text.slice(-limit); }
	let text = '';
	for (let i = message.parts.length - 1; i >= 0 && text.length < limit; i--) {
		const part = message.parts[i];
		if (part.type === 'text') { text = part.text.slice(-limit) + (text ? `\n${text}` : ''); }
	}
	return text.slice(-limit);
}

export function liveContext(chat: Pick<Chat, 'title' | 'mode' | 'status' | 'messages' | 'queued' | 'todos'>) {
	const metadata = {
		title: chat.title.slice(0, 160), mode: chat.mode, status: chat.status, queued: chat.queued.length,
		currentTask: chat.todos.find(todo => todo.status === 'in_progress')?.content.slice(0, 160),
	};
	const messages: { role: ChatMessage['role']; text: string }[] = [];
	let remaining = TOKEN_BUDGET - estimatedTokens(JSON.stringify({ ...metadata, messages }));
	for (let i = chat.messages.length - 1; i >= 0 && remaining > 20; i--) {
		const message = chat.messages[i];
		const text = recentText(message).trim();
		if (!text) { continue; }
		const entry = { role: message.role, text };
		const cost = estimatedTokens(JSON.stringify(entry) + ',');
		if (cost > remaining) {
			const chars = Array.from(text);
			let low = 0, high = chars.length;
			while (low < high) {
				const size = Math.ceil((low + high) / 2);
				const tail = { role: message.role, text: `…${chars.slice(-size).join('')}` };
				if (estimatedTokens(JSON.stringify(tail) + ',') <= remaining) { low = size; }
				else { high = size - 1; }
			}
			if (low) { messages.unshift({ role: message.role, text: `…${chars.slice(-low).join('')}` }); }
			break;
		}
		messages.unshift(entry);
		remaining -= cost;
	}
	return { ...metadata, messages };
}
