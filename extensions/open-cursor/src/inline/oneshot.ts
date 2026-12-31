/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Single turn text generation for terminal Cmd+K and commit messages.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { Services } from '../services';
import type { ModelInfo } from '../providers/types';
import { cliEnv } from '../cliAgents/detect';
import { runCliText } from '../cliAgents/text';
import { cliModelId, isEditorCliAgent, type EditorCliAgent } from '../shared/cliModels';

type CliTextModel = {
	readonly agent: EditorCliAgent;
	readonly binary: string;
	readonly model: string;
	readonly id: string;
	readonly label: string;
	readonly supportsFim: false;
	readonly maxOutputTokens?: undefined;
};
export type EditorModel = ModelInfo | CliTextModel;

export async function listCliTextModels(services: Services): Promise<CliTextModel[]> {
	const config = vscode.workspace.getConfiguration('openCursor');
	if (!config.get('cli.enabled', true) || (vscode.workspace.workspaceFolders?.length && !vscode.workspace.isTrusted)) { return []; }
	const hidden = new Set(config.get<string[]>('models.hiddenCli', []));
	const agents = await services.cli.detect().catch(() => []);
	return agents.flatMap(a => {
		const { id: agent, binaryPath: binary } = a;
		if (config.get<string[]>('cli.hidden', []).includes(agent) || !isEditorCliAgent(agent) || !binary || a.loggedIn === false) { return []; }
		return a.models.flatMap(m => {
			const id = cliModelId(agent, m.id);
			return hidden.has(id) ? [] : [{ id, agent, binary, model: m.id, label: `${a.label}: ${m.label}`, supportsFim: false as const }];
		});
	});
}

export async function* streamEditorText(services: Services, req: {
	readonly model: EditorModel;
	readonly system: string;
	readonly user: string;
	readonly signal: AbortSignal;
	readonly maxTokens: number;
	readonly temperature: number;
	readonly timeoutMs?: number;
}): AsyncGenerator<string> {
	const { model, system, user, signal } = req;
	if ('agent' in model) {
		const text = await runCliText({
			agent: model.agent, binary: model.binary, model: model.model, system, user, signal,
			env: await cliEnv(model.binary), timeoutMs: req.timeoutMs ?? 60_000
		});
		if (text && !signal.aborted) { yield text; }
		return;
	}
	for await (const ev of services.registry.stream({
		model, system, signal,
		messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
		maxTokens: req.maxTokens, temperature: req.temperature, thinking: false,
	})) {
		if (ev.type === 'text') { yield ev.text; }
		if (ev.type === 'done' && ev.stopReason === 'refusal') { throw new Error('The model declined this edit.'); }
		if (ev.type === 'done' && ev.stopReason === 'error') { throw new Error('The model stopped with an error.'); }
	}
}

export async function collectText(
	services: Services, model: EditorModel, system: string, user: string, signal: AbortSignal,
	opts: { maxTokens?: number; temperature?: number; onText?: (soFar: string) => void } = {},
): Promise<string> {
	let out = '';
	for await (const text of streamEditorText(services, { model, system, user, signal, maxTokens: opts.maxTokens ?? 1024, temperature: opts.temperature ?? 0.2 })) {
		out += text;
		opts.onText?.(out);
	}
	return out;
}

export async function pickEditorModel(services: Services, purpose: 'inline' | 'tab', modelId?: string): Promise<EditorModel | undefined> {
	const configured = vscode.workspace.getConfiguration('openCursor').get<string>(`models.${purpose}`);
	const selected = modelId || configured;
	if (selected?.startsWith('cli:')) {
		return (await listCliTextModels(services)).find(m => m.id === selected);
	}
	return (modelId ? services.registry.getModel(modelId) : undefined)
		?? services.registry.getDefaultModel(purpose)
		?? (purpose === 'inline' ? services.registry.getDefaultModel('chat') : undefined);
}
