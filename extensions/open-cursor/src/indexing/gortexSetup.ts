/* OpenCursor. MIT License. User-invoked Gortex management, never run on activation. */
import * as vscode from 'vscode';
import { access, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as path from 'node:path';
import type { ICodebaseIndex, Services } from '../services';
import { chooseFolder, deleteIndex, status, tracking } from './gortexTracking';
import { inside } from './smartTrack';
import { realpath } from 'node:fs/promises';
import { manageEmbeddings } from './gortexModels';
import { openGraph } from './gortexWeb';

const windows = process.platform === 'win32';

async function openGraphSource(query: string): Promise<void> {
	if (!vscode.workspace.isTrusted || vscode.env.remoteName) { throw new Error('Open a trusted local workspace to navigate from Graph Web.'); }
	// Uri.query is already decoded. Keep filenames containing &, # and % intact.
	const target: unknown = query.length <= 16384 ? JSON.parse(query) : null;
	if (!target || typeof target !== 'object' || !('repo' in target) || !('file' in target) || !('line' in target)) { throw new Error('Invalid graph link.'); }
	const { repo, file, line } = target;
	if (typeof repo !== 'string' || !repo || typeof file !== 'string' || !file || /[\x00-\x1f\\]/.test(file) || file.split('/').includes('..') ||
		typeof line !== 'number' || !Number.isSafeInteger(line) || line < 1 || line > 2147483647) { throw new Error('Invalid graph location.'); }
	const binary = await findBinary();
	if (!binary) { throw new Error('Gortex executable not found.'); }
	const repos = await status(async args => (await promisify(execFile)(binary, args, { timeout: 10000, maxBuffer: 16 * 1024 * 1024, windowsHide: true })).stdout);
	const matches = repos.filter(r => r.prefix === repo);
	if (matches.length !== 1) { throw new Error('Graph repository is missing or ambiguous. Refresh Graph Web.'); }
	const root = matches[0].path;
	const relative = file.startsWith(`${repo}/`) ? file.slice(repo.length + 1) : file;
	const candidate = path.resolve(root, relative);
	if (!inside(root, candidate)) { throw new Error('Graph path outside repository.'); }
	const source = await realpath(candidate);
	if (!inside(await realpath(root), source) || !(await stat(source)).isFile()) { throw new Error('Not a repository file.'); }
	const uri = vscode.Uri.file(source);
	if (!vscode.workspace.getWorkspaceFolder(uri) && await vscode.window.showWarningMessage('Open file outside this workspace?', { modal: true, detail: source }, 'Open') !== 'Open') { return; }
	await vscode.window.showTextDocument(uri, { selection: new vscode.Range(line - 1, 0, line - 1, 0) });
}

async function findBinary(): Promise<string | undefined> {
	const dirs = [...(process.env.PATH ?? '').split(path.delimiter), path.join(homedir(), '.local', 'bin')];
	if (windows && process.env.LOCALAPPDATA) { dirs.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'gortex')); }
	if (!windows) { dirs.push('/opt/homebrew/bin', '/usr/local/bin'); }
	for (const dir of new Set(dirs)) {
		if (!path.isAbsolute(dir)) { continue; }
		const file = path.join(dir, windows ? 'gortex.exe' : 'gortex');
		try {
			await access(file, constants.X_OK);
			if ((await stat(file)).isFile()) { return file; }
		} catch { continue; }
	}
	return undefined;
}

interface Action extends vscode.QuickPickItem {
	readonly args: string[];
	readonly warning?: string;
}

const daemonWarning = 'This affects all Gortex clients. Starting the daemon may download models, re-embed tracked code, and send code to the configured embedding API. Check the global configuration first.';
const actions: Action[] = [
	{ label: 'Daemon status', args: ['daemon', 'status'] },
	{ label: 'Start daemon', args: ['daemon', 'start', '--detach'], warning: daemonWarning },
	{ label: 'Restart daemon', args: ['daemon', 'restart'], warning: daemonWarning },
	{ label: 'Stop daemon', args: ['daemon', 'stop'], warning: 'This disconnects every client using the shared daemon.' },
	{ label: 'Show daemon logs', args: ['daemon', 'logs', '-n', '50'] },
	{ label: 'Service status', args: ['daemon', 'service-status'] },
	{ label: 'Start at login', args: ['daemon', 'install-service'], warning: 'Install the Gortex user service. ' + daemonWarning },
	{ label: 'Remove login service', args: ['daemon', 'uninstall-service'], warning: 'Remove the shared Gortex user service. Other clients may lose access.' },
	{ label: 'Assistant setup wizard', description: 'Optional · not needed for native search', args: ['install', '-i'], warning: 'The Gortex wizard can modify other assistants’ configuration and install hooks. Choose integrations in the terminal.' },
	{ label: 'Upgrade Gortex', args: ['upgrade', '--run'], warning: 'Replace the installed binary using the upstream updater. Do not use this for a custom fork.' },
];

async function terminal(index: ICodebaseIndex, file: string, action: Action): Promise<void> {
	if (action.warning && await vscode.window.showWarningMessage(`${action.label}?`, {
		modal: true, detail: `${action.warning}\n\n${file} ${action.args.join(' ')}`,
	}, 'Continue') !== 'Continue') { return; }
	if (!action.warning) {
		const { stdout, stderr } = await promisify(execFile)(file, action.args, { cwd: homedir(), timeout: 20000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
		const report = await vscode.workspace.openTextDocument({ language: 'plaintext', content: stdout || stderr || 'Gortex returned no output.' });
		await vscode.window.showTextDocument(report, { preview: true });
		return;
	}
	const term = vscode.window.createTerminal({ name: `Gortex: ${action.label}`, shellPath: file, shellArgs: action.args, cwd: homedir(), strictEnv: true, env: { ...process.env } });
	const close = vscode.window.onDidCloseTerminal(t => {
		if (t !== term) { return; }
		close.dispose();
		if (t.exitStatus?.code === undefined) { return; }
		if (t.exitStatus.code !== 0) { void vscode.window.showErrorMessage(`${action.label} failed (exit ${t.exitStatus.code}). Check Gortex setup and daemon logs.`); return; }
		void vscode.window.showInformationMessage(`${action.label} completed.`);
		if (vscode.workspace.getConfiguration('openCursor.index').get('backend') === 'gortex') { void index.rebuild(); }
	});
	term.show();
}

async function setup(index: ICodebaseIndex): Promise<void> {
	const binary = await findBinary();
	const choices = [
		{ label: 'Use Gortex in OpenCursor', description: 'Enable native codebase search', id: 'enable' },
		{ label: 'Manage embedding models…', description: 'Global Gortex configuration', id: 'models' },
		{ label: 'Installation guide', id: 'guide' },
	];
	if (!binary) { choices.unshift({ label: 'Install Gortex…', description: 'Official installer', id: 'install' }); }
	const pick = await vscode.window.showQuickPick([...choices, ...(binary ? actions : [])], { title: 'Gortex · Setup and daemon', placeHolder: binary ?? 'Gortex not found on PATH. Install it or restart OpenCursor after updating PATH.' });
	if (!pick) { return; }
	if ('args' in pick && binary) { return terminal(index, binary, pick); }
	if (!('id' in pick)) { return; }
	switch (pick.id) {
		case 'guide': await vscode.env.openExternal(vscode.Uri.parse('https://github.com/zzet/gortex/blob/main/docs/installation.md')); return;
		case 'models': return models(index);
		case 'enable': {
			const config = vscode.workspace.getConfiguration('openCursor.index');
			await config.update('backend', 'gortex', vscode.ConfigurationTarget.Global);
			await config.update('enabled', true, vscode.ConfigurationTarget.Global);
			if (vscode.workspace.getConfiguration('openCursor.index').get('backend') === 'gortex') { await index.rebuild(); }
			await vscode.commands.executeCommand('openCursor.settings.open', 'indexing');
			return;
		}
		case 'install': {
			const shell = windows ? 'powershell.exe' : '/bin/sh';
			const args = windows ? ['-NoProfile', '-Command', 'Invoke-RestMethod https://get.gortex.dev/install.ps1 | Invoke-Expression'] : ['-c', 'set -eu; script=$(mktemp); trap \'rm -f "$script"\' EXIT; curl -fsSL --proto "=https" --proto-redir "=https" https://get.gortex.dev -o "$script"; sh "$script"'];
			return terminal(index, shell, { label: 'Install Gortex', args, warning: 'Download and run the official installer. It can install or update Gortex and change your user PATH. Reopen Setup when it exits.' });
		}
	}
}

async function models(index: ICodebaseIndex): Promise<void> {
	const restart = await manageEmbeddings();
	if (!restart) { return; }
	const binary = await findBinary();
	if (!binary) { return setup(index); }
	const pick = await vscode.window.showQuickPick(actions.filter(a => a.args[1] === 'start' || a.args[1] === 'restart'), { title: 'Apply Gortex settings', placeHolder: 'Choose how to apply, or press Escape to keep the saved settings for later.' });
	if (pick) { await terminal(index, binary, pick); }
}

export function registerGortexMenus(ctx: vscode.ExtensionContext, services: Services): void {
	const { index } = services;
	let busy = false;
	async function reviewShards(): Promise<void> {
		if (vscode.env.remoteName || !vscode.workspace.workspaceFolders?.length) { throw new Error('Open a trusted local workspace to review Smart Track.'); }
		const root = await chooseFolder();
		if (root && vscode.workspace.isTrusted) { await vscode.commands.executeCommand('openCursor.chat.startTask', `/smart track ${root}`, 'agent'); }
	}
	async function manage(action: 'tracking' | 'deleteIndex'): Promise<void> {
		if (busy) { void vscode.window.showWarningMessage('A Gortex tracking operation is already running.'); return; }
		const choice = action === 'tracking' ? await vscode.window.showQuickPick(['Smart Track', 'Track folder', 'Track large folder', 'Track as worktree', 'Refresh tracked root', 'Untrack…'], { title: 'Gortex · Repository tracking' }) : action;
		if (!choice) { return; }
		if (choice === 'Smart Track') { return reviewShards(); }
		if (busy || !vscode.workspace.isTrusted) { return; }
		busy = true;
		try {
			const binary = await findBinary();
			if (!binary) { await setup(index); return; }
			if (action === 'deleteIndex') { await deleteIndex(binary); }
			else { await tracking(binary, choice); }
		} finally {
			busy = false;
			if (vscode.workspace.getConfiguration('openCursor.index').get('backend') === 'gortex') { await index.rebuild(); }
		}
	}
	for (const [name, menu] of [
		['setup', setup], ['embeddings', models], ['graph', () => openGraph(ctx)],
		['smartTrack', reviewShards], ['tracking', () => manage('tracking')], ['deleteIndex', () => manage('deleteIndex')],
	] as const) {
		ctx.subscriptions.push(vscode.commands.registerCommand(`openCursor.gortex.${name}`, async () => {
			if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage('Trust this workspace before managing Gortex.'); return; }
			try { await menu(index); } catch (error) {
				void vscode.window.showErrorMessage(`Gortex: ${error instanceof Error ? error.message : 'Setup failed'}`);
			}
		}));
	}
	ctx.subscriptions.push(vscode.window.registerUriHandler({
		async handleUri(uri) {
			if (uri.path === '/gortex/open' && !uri.fragment) {
				try { await openGraphSource(uri.query); } catch (error) {
					void vscode.window.showErrorMessage(`Gortex: ${error instanceof Error ? error.message : 'Cannot open graph location.'}`);
				}
				return;
			}
			if (uri.path === '/gortex/smart-track' && !uri.query && !uri.fragment) {
				await vscode.commands.executeCommand('openCursor.gortex.smartTrack');
			}
		},
	}));
}
