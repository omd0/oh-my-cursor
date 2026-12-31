/* OpenCursor. MIT License. */
import type { ToolDef } from './types';

interface Args { title?: string; html?: string; height?: number }

/** The chat owns the page. The tool part carries its source; the model only gets a receipt. */
export const showHtmlPage: ToolDef<Args> = {
	readOnly: true,
	schema: {
		name: 'show_html_page',
		description: 'OMC Chat Visualizer: display interactive HTML inline for requested charts, diagrams, simulations and replays. Use self-contained HTML with embedded CSS, SVG, canvas and inline script tags. Use addEventListener, not onclick attributes. No network, CDN, navigation, editor API or external files. Host provides --background, --foreground, --card, --muted-foreground, --primary, --border, --chart-1 through --chart-6. Make it fluid for a narrow sidebar.',
		parameters: {
			type: 'object', required: ['html'], additionalProperties: false,
			properties: {
				title: { type: 'string', description: 'Short accessible title' },
				html: { type: 'string', description: 'HTML source, not a file path or Markdown fence. Maximum 200000 characters.' },
				height: { type: 'integer', minimum: 120, maximum: 1200, description: 'Initial height in pixels; content can grow.' },
			},
		},
	},
	async run(args) {
		if (typeof args.html !== 'string' || !args.html.trim() || args.html.length > 200000 || !/<[a-z!]/i.test(args.html)) {
			return { isError: true, content: 'Provide self-contained HTML markup of up to 200000 characters.' };
		}
		return { content: 'Page added inline to the conversation. Do not repeat the HTML or create a separate file.' };
	},
	title(args, status) {
		if (status === 'running') { return 'Creating visualization'; }
		return typeof args.title === 'string' && args.title.trim() ? args.title.trim().slice(0, 120) : 'Visualization';
	},
};
