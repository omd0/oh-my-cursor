/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import { clip, str, truncateMiddle, type ToolDef } from './types';
import { msg } from './fsutil';

interface Args { query?: string; target_directories?: string[] }

export const codebaseSearch: ToolDef<Args> = {
	readOnly: true,
	schema: {
		name: 'codebase_search',
		description: 'Search the workspace index for symbol definitions or relevant code. Prefer a symbol name when known; otherwise describe the concept. Gortex can fall back from symbol matches to context search, then to keyword search. Use grep for literal text.',
		parameters: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'A symbol name such as retryUpload, or a description such as retry logic for failed uploads.' },
				target_directories: { type: 'array', items: { type: 'string' }, description: 'Optional directories to restrict the search to.' },
			},
			required: ['query'],
		},
	},
	async run(args, ctx) {
		const query = str(args.query);
		if (!query) { return { content: 'Missing required argument: query', isError: true }; }
		try {
			const dirs = Array.isArray(args.target_directories) ? args.target_directories.filter(d => typeof d === 'string' && d) : [];
			const includeGlob = dirs.length ? (dirs.length === 1 ? `${dirs[0].replace(/\/$/, '')}/**` : `{${dirs.map(d => d.replace(/\/$/, '') + '/**').join(',')}}`) : undefined;
			const results = await ctx.services.index.search(query, { limit: 10, includeGlob, signal: ctx.signal });
			if (!results.length) { return { content: 'No results. Try grep or glob_file_search.', output: '0 results' }; }
			const out = results.map(r => `${r.path}:${r.startLine}-${r.endLine}\n${truncateMiddle(r.text, 1800)}`).join('\n\n---\n\n');
			return { content: out, output: `${results.length} results` };
		} catch (e) {
			return { content: `Codebase search failed: ${msg(e)}`, isError: true };
		}
	},
	title(args, status, r) {
		const q = clip(args.query ?? '', 50);
		return status === 'done' ? `Searched codebase \`${q}\`${r?.output ? ` · ${r.output}` : ''}` : `Searching codebase \`${q}\``;
	},
};
