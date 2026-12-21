import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { load } from 'js-yaml';
import { configuredModel, saveModel, updateEmbedding } from '../gortexConfig';

const initial = '# keep\nrepos:\n  - path: /src\nembedding:\n    provider: local\n    variant: fp32\n    api_concurrency: 3\n';

test('API selection preserves unrelated Gortex settings and safely quotes model identifiers', () => {
	const api = { provider: 'api', api_url: 'https://example.org/v1', api_model: 'model: #quoted' } as const;
	const next = updateEmbedding(initial, api);
	assert.deepEqual(load(next), { repos: [{ path: '/src' }], embedding: { ...api, enabled: true, variant: 'fp32', api_concurrency: 3 } });
	assert.ok(next.startsWith('# keep\n'));
	assert.equal(configuredModel(next), 'API · model: #quoted');
});

test('disable preserves the previous model and local automatic clears the variant', () => {
	const off = updateEmbedding(initial, { provider: 'off' });
	assert.equal(configuredModel(off), 'Disabled');
	assert.equal(configuredModel(updateEmbedding(off, { provider: 'local', variant: '' })), 'Local · automatic');
	assert.throws(() => updateEmbedding('embedding: {enabled: true}', { provider: 'off' }), /block-style/);
});

test('model writes create a new config, back up existing settings and refuse competing edits', async () => {
	const dir = await mkdtemp(path.join(tmpdir(), 'omc-models-'));
	const file = path.join(dir, 'config.yaml');
	try {
		await saveModel(file, '', { provider: 'static' });
		assert.deepEqual(load(await readFile(file, 'utf8')), { embedding: { enabled: true, provider: 'static' } });
		await writeFile(file, initial);
		await assert.rejects(saveModel(file, '', { provider: 'off' }), /changed/);
		assert.equal(await readFile(file, 'utf8'), initial);
		await saveModel(file, initial, { provider: 'off' });
		const backup = (await readdir(dir)).find(name => name.endsWith('.bak'));
		assert.ok(backup);
		assert.equal(await readFile(path.join(dir, backup), 'utf8'), initial);
		assert.equal(configuredModel(await readFile(file, 'utf8')), 'Disabled');
	} finally { await rm(dir, { recursive: true, force: true }); }
});
