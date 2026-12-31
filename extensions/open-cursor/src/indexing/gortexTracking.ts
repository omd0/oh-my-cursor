/* OpenCursor. MIT License. Interactive tracking only; never exposed to agent tools. */
import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute } from 'node:path';
import { realpath } from 'node:fs/promises';
import { checkedRoot, inside, type Repo } from './smartTrack';

type Run = (args: string[]) => Promise<string>;
const confirm = async (message: string, detail: string) => await vscode.window.showWarningMessage(message, { modal: true, detail }, 'Continue') === 'Continue';
const notify = (message: string) => { void vscode.window.showInformationMessage(`Gortex: ${message}`); };

export async function status(run: Run): Promise<Repo[]> {
	const data = JSON.parse(await run(['daemon', 'status', '--format', 'json']));
	const repos = data.tracked_repos ?? [];
	if (data.ready !== true || !Array.isArray(repos) || !repos.every(r => typeof r?.path === 'string' && isAbsolute(r.path) && typeof r.prefix === 'string')) {
		throw new Error('The daemon is not ready or returned an invalid repository list. Check daemon status.');
	}
	return repos;
}

async function refreshRoot(dir: string, run: Run) {
	const result = JSON.parse(await run(['call', 'reindex_repository', '--repo', dir, '--json', JSON.stringify({ path: dir }), '--format', 'json']));
	if (!Number.isSafeInteger(result.stale_file_count) || result.full_retrack || result.failed_files?.length) { throw new Error(`Incomplete incremental refresh: ${dir}`); }
	return Number(result.stale_file_count);
}

export async function deleteIndex(binary: string): Promise<void> {
	const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
	if (!folders.length || vscode.env.remoteName) { throw new Error('Open a local workspace to delete its Gortex index.'); }
	const roots = await Promise.all(folders.map(f => checkedRoot(f.uri.fsPath)));
	const run = async (args: string[]) => (await promisify(execFile)(binary, args, {
		cwd: roots[0], windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024,
	})).stdout;
	const repos = (await status(run)).filter(r => roots.some(root => inside(root, r.path) || inside(r.path, root)));
	if (!repos.length) { notify('No tracked index for this workspace.'); return; }
	const repo = repos.length === 1 ? repos[0] : (await vscode.window.showQuickPick(
		repos.map(r => ({ label: r.prefix, description: r.path, repo: r })), { title: 'Delete Index · Choose one repository' },
	))?.repo;
	if (!repo) { return; }
	if (repo.loading || repo.unloaded || repo.missing || await checkedRoot(repo.path) !== repo.path) {
		throw new Error('The repository is missing, loading or has moved. Refresh status and try again.');
	}
	// Unlike untrack, forget always previews first and never silently demotes a worktree.
	const args = ['repos', 'forget', repo.path, '--index', repo.path, '--format', 'json'];
	const preview = async () => {
		const plan = JSON.parse(await run(args));
		if (plan?.status !== 'preview' || plan.action !== 'forget' || plan.confirm_required !== true || plan.prefix !== repo.prefix) {
			throw new Error('Gortex did not return a deletion preview for this repository.');
		}
		if (plan.blockers?.length) { throw new Error(`Cannot delete this index: ${plan.blockers.join('; ')}`); }
		return plan;
	};
	const plan = await preview();
	const affected = (plan.closure ?? []).map((d: { kind: string; id: string; detail: string }) => `${d.kind}: ${d.detail || d.id}`);
	const detail = [repo.path, 'This removes tracking and the entire repository index, including nested projects. Source files are not deleted.',
		...(affected.length ? ['Also affected:', ...affected] : []), 'You will need to track the repository again to rebuild its index.'].join('\n\n');
	if (await vscode.window.showWarningMessage(`Delete the Gortex index for ${repo.prefix}?`, { modal: true, detail }, 'Delete Index') !== 'Delete Index') { return; }
	await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Deleting index for ${repo.prefix}` }, async () => {
		if (!vscode.workspace.isTrusted || await checkedRoot(repo.path) !== repo.path || JSON.stringify(await preview()) !== JSON.stringify(plan)) {
			throw new Error('The deletion plan changed. Review it again.');
		}
		const result = JSON.parse(await run([...args, '--confirm']));
		if (result?.status !== 'forgotten' || result.prefix !== repo.prefix) { throw new Error('Gortex did not confirm deletion. Refresh status before retrying.'); }
		notify(`Deleted index for ${repo.prefix}: ${result.nodes_removed} nodes, ${result.edges_removed} edges removed.`);
	});
}

export async function chooseFolder() {
	const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => ({ label: f.name, description: f.uri.fsPath }));
	const pick = await vscode.window.showQuickPick([...folders, { label: 'Choose another folder…', description: '' }], { title: 'Gortex · Choose a project folder' });
	if (!pick) { return; }
	const dir = pick.description || (await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, canSelectMany: false, openLabel: 'Select project' }))?.[0]?.fsPath;
	return dir && checkedRoot(dir);
}

export async function tracking(file: string, action: string): Promise<void> {
	const root = await chooseFolder();
	if (!root) { return; }
	await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Gortex · ${action}`, cancellable: true }, async (progress, token) => {
		const controller = new AbortController();
		const signal = controller.signal;
		const listener = token.onCancellationRequested(() => controller.abort());
		const run: Run = async args => {
			signal.throwIfAborted();
			progress.report({ message: args.slice(0, 2).join(' ') });
			const { stdout } = await promisify(execFile)(file, args, { cwd: root, signal, windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024 });
			return stdout.trim();
		};
		try {
			const repos = await status(run);
			if (action === 'Untrack…' || action === 'Refresh tracked root') {
				const options = repos.filter(r => inside(root, r.path)).map(r => ({ label: r.prefix, description: r.path, repo: r }));
				if (!options.length) { notify('No tracked roots in this folder.'); return; }
				const pick = await vscode.window.showQuickPick(options, { title: action });
				if (!pick) { return; }
				const dir = pick.repo.path;
				if (action === 'Refresh tracked root') {
					if (await confirm('Refresh this index?', `${dir}\nChanged code may be sent to the configured embedding provider.`)) { notify(`${await refreshRoot(dir, run)} changed files indexed.`); }
				} else if (await confirm('Remove tracking for this root?', `${dir}\nThis can demote a worktree immediately or remove indexed data after another confirmation.`)) {
					const result = JSON.parse(await run(['untrack', dir, '--format', 'json']));
					if (result.status === 'preview') {
						if (!await confirm('Confirm removal from the Gortex index', JSON.stringify(result, null, 2))) { return; }
						await run(['untrack', dir, '--format', 'json', '--confirm']);
					}
					notify(`Untracked ${dir}`);
				}
			} else {
				const flags = action === 'Track large folder' ? ['--force-large'] : action === 'Track as worktree' ? ['--as-worktree'] : [];
				if (await confirm(`${action}?`, `${root}\nIndexing may send code to the configured embedding provider.`)) {
					if (await realpath(root) !== root) { throw new Error('Folder changed. Choose it again.'); }
					notify(await run(['track', root, ...flags]) || `Tracking requested for ${root}`);
				}
			}
		} catch (error) {
			if (!signal.aborted) { throw error; }
			notify('Cancelled. Previously completed steps were kept.');
		} finally { listener.dispose(); }
	});
}
