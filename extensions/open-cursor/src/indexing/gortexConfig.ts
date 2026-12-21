/* OpenCursor. MIT License. Edit only Gortex's user-level embedding keys. */
import { load, JSON_SCHEMA } from 'js-yaml';
import { isDeepStrictEqual } from 'node:util';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

export type Selection = { provider: 'static' | 'off' } | { provider: 'local'; variant: string } | { provider: 'api'; api_url: string; api_model: string };

function mapping(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parse(text: string) {
	let doc: unknown;
	try { doc = load(text, { schema: JSON_SCHEMA }) ?? {}; } catch { throw new Error('Invalid Gortex YAML. Check the global configuration.'); }
	if (!mapping(doc) || (doc.embedding !== undefined && !mapping(doc.embedding))) { throw new Error('Expected a mapping for Gortex embedding settings.'); }
	return { doc, embedding: doc.embedding ?? {} };
}

export function configuredModel(text: string): string {
	const { embedding: e } = parse(text);
	if (e.enabled === false) { return 'Disabled'; }
	if (e.provider === 'local') { return `Local · ${e.variant || 'automatic'}`; }
	if (e.provider === 'api') { return `API · ${e.api_model || 'default'}`; }
	return e.provider === 'static' || e.enabled ? 'Static · GloVe' : 'Daemon default';
}

export function updateEmbedding(text: string, choice: Selection): string {
	const { doc, embedding } = parse(text);
	const patch = choice.provider === 'off' ? { enabled: false } : { enabled: true, ...choice };
	const newline = text.includes('\r\n') ? '\r\n' : '\n';
	const lines = text.split(/\r?\n/);
	let start = lines.findIndex(line => /^embedding:\s*(?:#.*)?$/.test(line));
	if (start < 0) {
		if ('embedding' in doc) { throw new Error('Use block-style embedding settings in config.yaml first.'); }
		if (lines.at(-1) === '') { lines.pop(); }
		start = lines.push('embedding:') - 1;
		lines.push('');
	}
	let end = start + 1;
	while (end < lines.length && !/^[^\s#]/.test(lines[end])) { end++; }
	const block = lines.slice(start + 1, end);
	const indent = block.find(line => /^ +\w/.test(line))?.match(/^ +/)?.[0] ?? '  ';
	for (const [key, value] of Object.entries(patch)) {
		const pos = block.findIndex(line => line.startsWith(`${indent}${key}:`));
		const line = `${indent}${key}: ${JSON.stringify(value)}`;
		if (pos < 0) { block.unshift(line); } else { block[pos] = line; }
	}
	lines.splice(start + 1, end - start - 1, ...block);
	const next = lines.join(newline);
	if (!isDeepStrictEqual(parse(next).doc, { ...doc, embedding: { ...embedding, ...patch } })) {
		throw new Error('Cannot safely update this YAML layout. Edit config.yaml manually.');
	}
	return next;
}

export async function readConfig(file: string): Promise<string> {
	try { return await fs.readFile(file, 'utf8'); } catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return ''; }
		throw error;
	}
}

export async function saveModel(file: string, initial: string, choice: Selection): Promise<void> {
	const next = updateEmbedding(initial, choice);
	await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const tmp = `${file}.${randomUUID()}.tmp`;
	await fs.writeFile(tmp, next, { mode: 0o600, flag: 'wx' });
	try {
		if (await readConfig(file) !== initial) { throw new Error('Gortex configuration changed. Reopen the menu to retry.'); }
		if (!initial) {
			try { await fs.link(tmp, file); return; } catch (error) {
				if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) { throw error; }
			}
			if (await readConfig(file) !== '') { throw new Error('Gortex configuration was created while the menu was open. Retry.'); }
		}
		if (!(await fs.lstat(file)).isFile()) { throw new Error('Cannot replace a linked Gortex configuration.'); }
		await fs.writeFile(`${file}.omc-${Date.now()}.bak`, initial, { mode: 0o600, flag: 'wx' });
		await fs.rename(tmp, file);
	} finally { await fs.rm(tmp, { force: true }); }
}
