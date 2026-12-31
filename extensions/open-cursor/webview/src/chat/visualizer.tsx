/* OpenCursor. MIT License. */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { post } from './host';
import './visualizer.css';

const tokens = {
	background: '--vscode-sideBar-background', foreground: '--oc-fg', muted: '--oc-ink-6',
	'muted-foreground': '--oc-fg-2', card: '--oc-ink-4', border: '--oc-stroke', primary: '--oc-accent',
	accent: '--oc-accent', destructive: '--oc-error', warning: '--vscode-editorWarning-foreground', success: '--oc-add',
	'chart-1': '--vscode-charts-blue', 'chart-2': '--vscode-charts-green', 'chart-3': '--vscode-charts-orange',
	'chart-4': '--vscode-charts-purple', 'chart-5': '--vscode-charts-yellow', 'chart-6': '--vscode-charts-red',
	'font-sans': '--vscode-font-family', 'font-mono': '--vscode-editor-font-family',
};

// Parse generated markup only inside the opaque frame. The inherited webview CSP still
// requires a nonce; the second policy also forbids external scripts bearing that nonce.
function page(html: string): string {
	const nonce = document.querySelector<HTMLScriptElement>('script[nonce][src]')?.nonce ?? '';
	const source = JSON.stringify(html).replaceAll('<', '\\u003c');
	return `<!doctype html><html><head><meta charset="utf-8">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-src 'none'">
	<meta name="referrer" content="no-referrer">
	<style>:root{--radius:8px;color-scheme:light dark}body{margin:0;color:var(--foreground);font:13px/1.5 var(--font-sans,system-ui);overflow-wrap:anywhere}*{box-sizing:border-box}button,input,select{font:inherit;accent-color:var(--primary)}img,svg,canvas{max-width:100%}</style>
	</head><body><script nonce="${nonce}">
	(() => {
		const nonce = document.currentScript.nonce;
		const notify = data => parent.postMessage({visualizer:true,...data}, '*');
		addEventListener('error', () => notify({error:true}));
		addEventListener('unhandledrejection', () => notify({error:true}));
		addEventListener('message', e => {
			if (e.source !== parent || !e.data?.visualizerTheme) return;
			for (const [name,value] of Object.entries(e.data.visualizerTheme)) document.documentElement.style.setProperty(name,value);
		});
		addEventListener('click', e => { if (e.target.closest?.('a,area')) e.preventDefault(); }, true);
		const doc = new DOMParser().parseFromString(${source}, 'text/html');
		doc.querySelectorAll('meta,base,link,iframe,object,embed,script[src]').forEach(node => node.remove());
		for (const attr of doc.body.attributes) document.body.setAttribute(attr.name,attr.value);
		document.head.append(...doc.head.childNodes);
		document.body.replaceChildren(...doc.body.childNodes);
		new ResizeObserver(() => notify({height:document.body.offsetHeight})).observe(document.body);
		for (const script of document.querySelectorAll('script')) {
			if (script.type && !['text/javascript','application/javascript','module'].includes(script.type)) continue;
			const run = document.createElement('script');
			run.nonce = nonce;
			run.type = script.type;
			run.textContent = script.textContent;
			script.replaceWith(run);
		}
	})();</script></body></html>`;
}

export function Visualizer({ html, title, height }: { html: string; title: string; height?: unknown }): ReactElement {
	const frame = useRef<HTMLIFrameElement>(null);
	const box = useRef<HTMLDialogElement>(null);
	const [full, setFull] = useState(false);
	const [source, setSource] = useState(false);
	const [revision, setRevision] = useState(0);
	const [failed, setFailed] = useState(false);
	const [size, setSize] = useState<number>();
	const srcDoc = useMemo(() => page(html), [html]);
	const theme = () => {
		const el = frame.current;
		if (!el) { return; }
		const css = getComputedStyle(el);
		const values: Record<string, string> = { 'color-scheme': document.body.classList.contains('vscode-light') || document.documentElement.dataset.theme === 'light' ? 'light' : 'dark' };
		for (const [key, token] of Object.entries(tokens)) {
			const value = css.getPropertyValue(token).trim();
			if (value) { values['--' + key] = value; }
		}
		el.contentWindow?.postMessage({ visualizerTheme: values }, '*');
	};
	useEffect(() => {
		const observe = new MutationObserver(theme);
		for (const el of [document.body, document.documentElement]) { observe.observe(el, { attributes: true }); }
		const receive = (e: MessageEvent) => {
			if (!frame.current || e.source !== frame.current.contentWindow || e.data?.visualizer !== true) { return; }
			if (e.data.error === true) { setFailed(true); }
			if (Number.isFinite(e.data.height) && e.data.height > 0) { setSize(Math.min(1200, Math.ceil(e.data.height) + 4)); }
		};
		window.addEventListener('message', receive);
		return () => { observe.disconnect(); window.removeEventListener('message', receive); };
	}, []);
	const expand = () => {
		const dialog = box.current;
		if (!dialog) { return; }
		dialog.close();
		if (full) { dialog.show(); } else { dialog.showModal(); }
		setFull(!full);
	};
	const initial = typeof height === 'number' && Number.isFinite(height) ? Math.max(120, Math.min(1200, height)) : 300;
	return <dialog open ref={box} className="oc-visualizer" aria-label={title} onCancel={e => { e.preventDefault(); expand(); }} onKeyDown={e => {
		if (full && e.key === 'Escape') { e.preventDefault(); expand(); }
	}}>
		<header><strong title={title}>{title}</strong>
			<button type="button" onClick={() => setSource(!source)}>{source ? 'Preview' : 'Code'}</button>
			{source ? <button type="button" onClick={() => post({ type: 'copy', text: html })}>Copy</button> : <button type="button" onClick={() => { setFailed(false); setSize(undefined); setRevision(revision + 1); }}>Reset</button>}
			<button type="button" onClick={expand}>{full ? 'Restore' : 'Expand'}</button>
		</header>
		{failed && <small role="alert">A visualization script failed. Check Code or reset the preview.</small>}
		{source && <pre>{html}</pre>}
		<iframe key={revision} hidden={source} ref={frame} title={title} sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={srcDoc} onLoad={theme} style={{ height: Math.max(size ?? 0, height === undefined && size ? 120 : initial) }} />
	</dialog>;
}
