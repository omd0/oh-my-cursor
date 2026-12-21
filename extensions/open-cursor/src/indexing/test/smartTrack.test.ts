import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyProjectProposal, batchProjects, checkedRoot, parseNativePlan } from '../smartTrack';

const root = '/checkout/repo';
const fixture = () => ({
	version: 2,
	root,
	workspace: 'repo-workspace',
	fingerprint: 'stable-fingerprint',
	projects: [
		{ path: '.', name: 'repo', summary: 'Repository root', native: { owner: 'gortex' } },
		{ path: 'apps/web', name: 'web', summary: 'Web app' },
		{ path: 'apps/web/packages/ui', name: 'ui', summary: 'Shared UI package' },
	],
	exclusions: ['node_modules'],
	warnings: ['LSP unavailable'],
	embeddings: true,
	nativePlanData: { retained: true },
});

test('native Smart Track plan preserves nested projects and additional fields', () => {
	const plan = parseNativePlan(JSON.stringify(fixture()), root);
	assert.deepEqual(plan.projects.map(project => project.path), ['.', 'apps/web', 'apps/web/packages/ui']);
	assert.deepEqual(plan.nativePlanData, { retained: true });
	assert.deepEqual(plan.projects[0].native, { owner: 'gortex' });
	assert.throws(() => parseNativePlan(JSON.stringify({ projects: [] }), root), /legacy or invalid/);
	assert.throws(() => parseNativePlan(JSON.stringify({ ...fixture(), root: '.' }), root), /legacy or invalid/);
});

test('edited native plan can explicitly skip embeddings without losing extra fields', () => {
	const plan = fixture();
	plan.embeddings = false;
	assert.equal(parseNativePlan(JSON.stringify(plan), root).embeddings, false);
});

test('model project proposal changes only supplied project names and summaries', () => {
	const plan = parseNativePlan(JSON.stringify(fixture()), root);
	const proposed = applyProjectProposal(plan, JSON.stringify({
		projects: [
			{ path: '.', name: 'Monorepo', summary: 'Applications and shared packages' },
			{ path: 'apps/web/packages/ui', name: 'UI library', summary: 'Reusable interface components' },
		],
	}));
	assert.deepEqual(proposed.projects.map(project => project.path), ['.', 'apps/web/packages/ui']);
	assert.deepEqual(proposed.projects[0].native, { owner: 'gortex' });
	assert.deepEqual(proposed.nativePlanData, { retained: true });
	assert.throws(() => applyProjectProposal(plan, JSON.stringify({ projects: [{ path: '../secret', name: 'x' }] })), /unknown, duplicate or invalid/);
	assert.throws(() => applyProjectProposal(plan, JSON.stringify({ projects: [{ path: '.', name: 'x' }, { path: '.', name: 'y' }] })), /unknown, duplicate or invalid/);
});

test('model proposal batches are bounded by count and serialized size', () => {
	const projects = fixture().projects;
	assert.deepEqual(batchProjects(projects, 2).map(batch => batch.length), [2, 1]);
	assert.throws(() => batchProjects([{ path: '.', name: 'repo', summary: 'x'.repeat(200) }], 24, 100), /model request limit/);
});

test('Smart Track rejects a filesystem root', async () => {
	await assert.rejects(checkedRoot('/'), /filesystem root/);
});

test('checkedRoot accepts a canonical temporary directory', async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'omc-track-')));
	try { assert.equal(await checkedRoot(root), root); }
	finally { await rm(root, { recursive: true, force: true }); }
});
