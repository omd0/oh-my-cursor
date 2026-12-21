/* OpenCursor. MIT License. Gortex Web is separate from the daemon's JSON API. */
import * as vscode from 'vscode';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { mkdir, realpath, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { gortexRepos } from './gortex';
import { inside } from './smartTrack';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const local = 'http://127.0.0.1:3000/graph';
const key = 'openCursor.gortex.graphUrl';

export function graphUrl(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) { return; }
		if (url.pathname === '/') { url.pathname = '/graph'; }
		return url.href;
	} catch { return; }
}

async function available(url: string): Promise<boolean> {
	try {
		const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(1800) });
		await response.body?.cancel();
		return response.ok && !!response.headers.get('content-type')?.includes('text/html');
	} catch { return false; }
}

let viewerTerminal: vscode.Terminal | undefined;

async function graphScope(ctx: vscode.ExtensionContext): Promise<string | undefined> {
	const folders = vscode.workspace.workspaceFolders ?? [];
	if (!folders.length) { return ''; }
	const editor = vscode.window.activeTextEditor;
	const folder = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)) ??
		(folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a folder for Graph Web' }));
	if (!folder) { return; }
	if (folder.uri.scheme !== 'file') { throw new Error('Graph Web requires a local folder.'); }
	const root = await realpath(folder.uri.fsPath);
	const repos = await gortexRepos([root], AbortSignal.timeout(6000));
	const parent = repos.filter(r => inside(r.dir, root)).sort((a, b) => b.dir.length - a.dir.length)[0];
	const targets = parent ? [parent] : repos;
	if (!targets.length) {
		const choice = await vscode.window.showWarningMessage(`No loaded Gortex graph for ${folder.name}.`, 'Smart Track', 'All repositories');
		if (choice === 'Smart Track') { await vscode.commands.executeCommand('openCursor.gortex.smartTrack'); }
		return choice === 'All repositories' ? '' : undefined;
	}
	// The browser receives only a capability, never a filesystem path to submit to the viewer.
	const dir = join(homedir(), '.cache', 'gortex-web', 'scopes');
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const id = randomUUID();
	const file = join(dir, id);
	const scope = { name: folder.name, expires: Date.now() + 86400000,
		folder: parent ? relative(parent.dir, root).split(sep).join('/') : '', repos: targets };
	await writeFile(file, JSON.stringify(scope), { flag: 'wx', mode: 0o600 });
	ctx.subscriptions.push({ dispose: () => { void unlink(file).catch(() => {}); } });
	return id;
}

export async function openGraph(ctx: vscode.ExtensionContext, configure = false): Promise<void> {
	const scope = await graphScope(ctx);
	if (scope === undefined) { return; }
	let url = graphUrl(ctx.globalState.get(key, local)) ?? local;
	if (!configure && !await available(url)) {
		const dir = join(homedir(), '.local', 'share', 'gortex-web');
		const server = join(dir, 'node_modules', 'next', 'dist', 'bin', 'next');
		if (url === local && existsSync(server) && existsSync(join(dir, '.next', 'BUILD_ID'))) {
			if (!viewerTerminal || viewerTerminal.exitStatus) {
				viewerTerminal = vscode.window.createTerminal({ name: 'Gortex Web', cwd: dir, shellPath: 'node', shellArgs: [server, 'start', '--hostname', '127.0.0.1', '--port', '3000'] });
			}
			const terminal = viewerTerminal;
			const deadline = Date.now() + 15000;
			while (!await available(url)) {
				if (Date.now() > deadline || terminal.exitStatus) {
					terminal.show(true);
					throw new Error('Gortex Web did not start. See the Gortex Web terminal.');
				}
				await delay(300);
			}
		} else {
			const action = await vscode.window.showWarningMessage(`Gortex Web is not responding at ${url}`, 'Change URL', 'Setup instructions');
			if (action === 'Change URL') { configure = true; }
			else if (action === 'Setup instructions') { await showInstructions(); return; }
			else { return; }
		}
	}
	if (configure) {
		const value = await vscode.window.showInputBox({ title: 'Local Gortex Web viewer', value: url, validateInput: input => graphUrl(input) ? undefined : 'Enter a loopback HTTP(S) address without credentials or query parameters.' });
		if (!value) { return; }
		url = graphUrl(value) ?? local;
		await ctx.globalState.update(key, url);
		if (!await available(url)) { throw new Error('Viewer URL saved, but Gortex Web is not running there yet.'); }
	}
	const browserUrl = new URL(url);
	if (vscode.env.uriScheme === 'omc') { browserUrl.searchParams.set('desktop', 'omc'); }
	if (scope) { browserUrl.searchParams.set('scope', scope); }
	if (!await vscode.env.openExternal(vscode.Uri.parse(browserUrl.href))) { throw new Error('Could not open the graph in your browser.'); }
	if (url === local) {
		try {
			const health = await fetch('http://127.0.0.1:7411/healthz', { signal: AbortSignal.timeout(1800), redirect: 'error' });
			await health.body?.cancel();
		} catch {
			if (await vscode.window.showWarningMessage('The graph viewer opened, but the default Gortex HTTP API on port 7411 is offline.', 'Setup instructions') === 'Setup instructions') { await showInstructions(); }
		}
	}
}

async function showInstructions(): Promise<void> {
	const content = `Gortex Web uses a separate local HTTP API, not the native search socket.

For a service-managed daemon, add the following flags to its existing start command, preserving its credentials and other settings. Restart it through its service manager when ready. Do not start a second daemon.

--http-addr 127.0.0.1:7411 --http-allowed-origin http://127.0.0.1:3000 --cors-origin http://127.0.0.1:3000

Only allow the trusted viewer origin. The API covers all tracked repositories. Configure authentication if required.

Build gortexhq/web with NEXT_PUBLIC_GORTEX_URL=http://127.0.0.1:7411 and serve it on 127.0.0.1:3000. Open ${local}. For other ports, adjust the origins and use Change URL.`;
	await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ content, language: 'plaintext' }));
}
