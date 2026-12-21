/* OpenCursor. MIT License. Native Smart Track plan validation; no tracking side effects. */
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';

const control = /[\x00-\x1f\x7f]/;

export interface Repo {
	readonly path: string; readonly prefix: string; readonly workspace?: string; readonly workspace_project?: string;
	readonly missing?: boolean; readonly unloaded?: boolean; readonly loading?: boolean; readonly last_index_unix?: number;
}

export interface SmartTrackProject {
	readonly path: string;
	readonly name: string;
	readonly summary: string;
	readonly [key: string]: unknown;
}

export interface SmartTrackPlan {
	readonly version: 2;
	readonly root: string;
	readonly workspace: string;
	readonly fingerprint: string;
	readonly projects: SmartTrackProject[];
	readonly exclusions: string[];
	readonly warnings: string[];
	readonly embeddings: boolean;
	readonly [key: string]: unknown;
}

export function inside(root: string, file: string): boolean {
	const rel = relative(root, file);
	return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export function ready(repo: Repo): boolean { return !!repo.last_index_unix && !repo.missing && !repo.unloaded && !repo.loading; }

export function batchProjects(projects: readonly SmartTrackProject[], maxItems = 24, maxBytes = 32 * 1024): SmartTrackProject[][] {
	const batches: SmartTrackProject[][] = [];
	let batch: SmartTrackProject[] = [];
	let bytes = 2;
	for (const project of projects) {
		const size = new TextEncoder().encode(JSON.stringify({ path: project.path, name: project.name, summary: project.summary })).byteLength + (batch.length ? 1 : 0);
		if (size + 2 > maxBytes) { throw new Error(`Project metadata exceeds the ${maxBytes}-byte model request limit: ${project.path}`); }
		if (batch.length && (batch.length >= maxItems || bytes + size > maxBytes)) {
			batches.push(batch);
			batch = [];
			bytes = 2;
		}
		batch.push(project);
		bytes += size;
	}
	if (batch.length) { batches.push(batch); }
	return batches;
}

export async function checkedRoot(input: string): Promise<string> {
	const root = await realpath(input);
	if (control.test(root) || root === dirname(root) || inside(root, await realpath(homedir())) || !(await stat(root)).isDirectory()) {
		throw new Error('Choose a project directory, not a filesystem root, home directory or its ancestor.');
	}
	return root;
}

export function parseNativePlan(text: string, root: string): SmartTrackPlan {
	const plan: unknown = JSON.parse(text);
	if (!plan || typeof plan !== 'object' || Array.isArray(plan)) { throw new Error('Gortex returned an invalid Smart Track plan.'); }
	const value = plan as Record<string, unknown>;
	if (!isAbsolute(root) || value.version !== 2 || value.root !== root || typeof value.workspace !== 'string' || !value.workspace ||
		typeof value.fingerprint !== 'string' || !value.fingerprint || typeof value.embeddings !== 'boolean' ||
		!Array.isArray(value.projects) || !Array.isArray(value.exclusions) || !Array.isArray(value.warnings) ||
		!value.exclusions.every(item => typeof item === 'string') || !value.warnings.every(item => typeof item === 'string')) {
		throw new Error('Gortex returned a legacy or invalid Smart Track plan. Reindex with native Smart Track and preview again.');
	}
	if (!value.projects.length || (value.projects[0] as Record<string, unknown> | null)?.path !== '.') {
		throw new Error('Native Smart Track must list the repository root as the first project.');
	}
	const paths = new Set<string>();
	for (const project of value.projects) {
		if (!project || typeof project !== 'object' || Array.isArray(project)) { throw new Error('Gortex returned an invalid Smart Track project.'); }
		const item = project as Record<string, unknown>;
		if (typeof item.path !== 'string' || !item.path || item.path.startsWith('/') || /^[a-zA-Z]:/.test(item.path) || item.path.includes('\\') ||
			(item.path !== '.' && item.path.split('/').some(part => !part || part === '..' || part === '.')) ||
			control.test(item.path) || typeof item.name !== 'string' || typeof item.summary !== 'string' || paths.has(item.path)) {
			throw new Error('Gortex returned an invalid or duplicate Smart Track project path.');
		}
		paths.add(item.path);
	}
	return value as unknown as SmartTrackPlan;
}

export function applyProjectProposal(plan: SmartTrackPlan, text: string): SmartTrackPlan {
	const proposal: unknown = JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1'));
	if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal) || !Array.isArray((proposal as Record<string, unknown>).projects)) {
		throw new Error('The model returned an invalid Smart Track project proposal.');
	}
	const available = new Map(plan.projects.map(project => [project.path, project]));
	const used = new Set<string>();
	const projects = ((proposal as { projects: unknown[] }).projects).map(item => {
		if (!item || typeof item !== 'object' || Array.isArray(item)) { throw new Error('The model returned an invalid Smart Track project proposal.'); }
		const suggested = item as Record<string, unknown>;
		if (typeof suggested.path !== 'string' || used.has(suggested.path) || !available.has(suggested.path) ||
			(suggested.name !== undefined && typeof suggested.name !== 'string') ||
			(suggested.summary !== undefined && typeof suggested.summary !== 'string')) {
			throw new Error('The model proposal contains an unknown, duplicate or invalid project.');
		}
		used.add(suggested.path);
		const original = available.get(suggested.path)!;
		return { ...original, ...(suggested.name === undefined ? {} : { name: suggested.name }), ...(suggested.summary === undefined ? {} : { summary: suggested.summary }) };
	});
	return { ...plan, projects };
}
