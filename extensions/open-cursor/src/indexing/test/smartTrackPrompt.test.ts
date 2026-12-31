import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { smartTrackPrompt } from '../smartTrackPrompt';

test('Smart Track starts a read-only v3 review and never treats a path as a command', async t => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'review repo ')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const prompt = await smartTrackPrompt(root, '');
	assert.ok(prompt.includes(JSON.stringify(root)));
	assert.match(prompt, /gortex smart-track plan "\$ROOT"/);
	assert.match(prompt, /ASCII map/);
	assert.match(prompt, /Only I may run apply/);
	assert.match(prompt, /smart-track validate/);
	const migration = await smartTrackPrompt(tmpdir(), `--migrate --no-embeddings ${root}`);
	assert.match(migration, /smart-track migrate/);
	assert.match(migration, /Keep all embeddings off/);
	await assert.rejects(smartTrackPrompt(root, '--apply'), /Usage/);
});
