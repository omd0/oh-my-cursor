/* OpenCursor. MIT License. Global Gortex models, separate from OMC's embedding settings. */
import * as vscode from 'vscode';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { readdir, stat } from 'node:fs/promises';
import { configuredModel, readConfig, saveModel, type Selection } from './gortexConfig';

function base(dir: string | undefined): string {
	return dir && path.isAbsolute(dir) ? path.join(dir, 'gortex') : path.join(homedir(), '.gortex');
}

const mini = 'sentence-transformers_all-MiniLM-L6-v2';
const variants = [
	['fp32', 'MiniLM-L6 · FP32', mini, 'model.onnx'],
	['bge_small', 'BGE small English v1.5', 'BAAI_bge-small-en-v1.5', 'model.onnx'],
	['jina_code', 'Jina v2 base code', 'jinaai_jina-embeddings-v2-base-code', 'model.onnx'],
	['o2', 'MiniLM-L6 · O2', mini, 'model_O2.onnx'],
	['o3', 'MiniLM-L6 · O3', mini, 'model_O3.onnx'],
	['o4', 'MiniLM-L6 · O4', mini, 'model_O4.onnx'],
	['qint8_arm64', 'MiniLM-L6 · INT8 ARM64', mini, 'model_qint8_arm64.onnx'],
	['qint8_avx512', 'MiniLM-L6 · INT8 AVX512', mini, 'model_qint8_avx512.onnx'],
	['quint8_avx2', 'MiniLM-L6 · UINT8 AVX2', mini, 'model_quint8_avx2.onnx'],
] as const;

async function cached(file: string) {
	try { return (await stat(file)).isFile(); } catch { return false; }
}

async function localModel(folder: string): Promise<Selection | undefined> {
	const items = await Promise.all(variants.map(async ([variant, label, dir, file]) => {
		const root = path.join(folder, dir);
		const present = await cached(path.join(root, 'tokenizer.json')) && (await cached(path.join(root, file)) || await cached(path.join(root, 'onnx', file)));
		return { label, variant, description: present ? 'Cached' : 'Download on first use', detail: variant };
	}));
	const pick = await vscode.window.showQuickPick([{ label: 'Automatic local backend', variant: '', description: 'Let Gortex choose', detail: 'Depends on the installed build' }, ...items], { title: 'Gortex · Local embedding model', placeHolder: 'Optimized variants require compatible hardware and runtime support.' });
	return pick && { provider: 'local', variant: pick.variant };
}

async function apiModel(): Promise<Selection | undefined> {
	const preset = await vscode.window.showQuickPick([
		{ label: 'Ollama', url: 'http://127.0.0.1:11434', model: 'nomic-embed-text' },
		{ label: 'LM Studio', url: 'http://127.0.0.1:1234/v1', model: '' },
		{ label: 'OpenAI', url: 'https://api.openai.com/v1', model: 'text-embedding-3-small' },
		{ label: 'Custom OpenAI-compatible server', url: '', model: '' },
	], { title: 'Gortex · Embedding API' });
	if (!preset) { return; }
	const endpoint = await vscode.window.showInputBox({ title: 'Embedding server base URL', value: preset.url, prompt: 'No credentials. Gortex appends the embedding route.', validateInput: raw => {
		try {
			const url = new URL(raw);
			const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
			if ((url.protocol === 'https:' || (local && url.protocol === 'http:')) && !url.username && !url.password && !url.search && !url.hash && !url.pathname.endsWith('/embeddings')) { return undefined; }
		} catch { return 'Enter a valid base URL.'; }
		return 'Use HTTPS or local HTTP without credentials, query, fragment or /embeddings.';
	} });
	if (!endpoint) { return; }
	const model = await vscode.window.showInputBox({ title: 'Embedding model ID', value: preset.model, prompt: 'The model must be available on this server. Set GORTEX_EMBEDDINGS_API_KEY in the daemon environment if required.', validateInput: s => s.trim() ? undefined : 'Enter a model ID.' });
	return model?.trim() ? { provider: 'api', api_url: endpoint.trim().replace(/\/+$/, ''), api_model: model.trim() } : undefined;
}

async function cacheMenu(folder: string): Promise<void> {
	const dirs = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return []; }
		throw error;
	});
	const models = dirs.filter(d => d.isDirectory()).map(d => ({ label: d.name, file: path.join(folder, d.name) }));
	if (!models.length) { void vscode.window.showInformationMessage('Gortex has no downloaded models. Choose a local model and start the daemon to download it.'); return; }
	const item = await vscode.window.showQuickPick(models, { title: 'Gortex · Downloaded model folders', placeHolder: folder });
	if (!item) { return; }
	const action = await vscode.window.showQuickPick(['Reveal in file manager', 'Move model folder to trash…'], { title: item.label });
	if (!action) { return; }
	const uri = vscode.Uri.file(item.file);
	if (action === 'Reveal in file manager') { await vscode.commands.executeCommand('revealFileInOS', uri); return; }
	if (await vscode.window.showWarningMessage(`Move ${item.label} to trash?`, { modal: true, detail: 'This removes all cached variants in the folder for all projects. Stop the daemon first. Selected models may download again on startup.' }, 'Move to trash') === 'Move to trash') {
		await vscode.workspace.fs.delete(uri, { recursive: true, useTrash: true });
	}
}

export const gortexConfigFile = path.join(base(process.env.XDG_CONFIG_HOME), 'config.yaml');

export async function modelLabel(): Promise<string> {
	try { return configuredModel(await readConfig(gortexConfigFile)); }
	catch { return 'Unavailable · check config.yaml'; }
}

export async function manageEmbeddings(): Promise<boolean> {
	const file = gortexConfigFile;
	const folder = path.join(base(process.env.XDG_DATA_HOME), 'models');
	const initial = await readConfig(file);
	const pick = await vscode.window.showQuickPick([
		{ label: 'Built-in GloVe', description: 'Static · offline, no download', id: 'static' },
		{ label: 'Choose local model…', description: 'Cached and downloadable variants', id: 'local' },
		{ label: 'Configure API model…', description: 'Ollama, LM Studio, OpenAI or custom', id: 'api' },
		{ label: 'Disable embeddings', description: 'Keep graph and keyword search', id: 'off' },
		{ label: 'Manage downloaded models…', description: 'Reveal or remove cached files', id: 'cache' },
		{ label: 'Open global configuration', description: file, id: 'config' },
		{ label: 'Apply saved settings…', description: 'Start or restart the daemon', id: 'apply' },
	], { title: `Gortex · Configured: ${configuredModel(initial)}`, placeHolder: 'Global settings · Environment and repository overrides may apply.' });
	if (!pick) { return false; }
	let choice: Selection | undefined;
	switch (pick.id) {
		case 'apply': return true;
		case 'config': {
			const uri = vscode.Uri.file(file);
			await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(await cached(file) ? uri : uri.with({ scheme: 'untitled' })));
			return false;
		}
		case 'cache': await cacheMenu(folder); return false;
		case 'local': choice = await localModel(folder); break;
		case 'api': choice = await apiModel(); break;
		case 'static': case 'off': choice = { provider: pick.id }; break;
	}
	if (!choice) { return false; }
	const detail = choice.provider === 'api' ? `${choice.api_model} at ${choice.api_url}. Tracked source code and any GORTEX_EMBEDDINGS_API_KEY will be sent to this server. Charges may apply.` : choice.provider === 'local' ? `Local model: ${choice.variant || 'automatic'}. Gortex downloads missing weights on first use.` : pick.label;
	if (await vscode.window.showWarningMessage('Change global Gortex embeddings?', { modal: true, detail: `${detail}\n\nApplies to all tracked repositories on the next daemon start. Re-indexing may take time. Environment and project overrides take precedence.\n${file}` }, 'Save settings') !== 'Save settings') { return false; }
	await saveModel(file, initial, choice);
	void vscode.window.showInformationMessage('Gortex settings saved. Start or restart the daemon to apply them.');
	return true;
}
