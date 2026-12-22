/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *  Types shared by the CLI agent runners and parsers. No vscode import, so they run in plain node tests.
 *--------------------------------------------------------------------------------------------*/

import type { ChatMode, ToolPart } from '../shared/protocol';
import type { ToolSchema } from '../providers/types';

export type CliAgentId = 'claude-code' | 'codex' | 'grok' | 'gemini-cli' | 'opencode' | 'pi';
export type AutoRun = 'ask' | 'allowlist' | 'auto' | 'always';
export type Approval = 'run' | 'skip' | 'allowAlways';

/** What a runner reports back. Mirrors CliTurnCallbacks but with plain file paths instead of vscode.Uri. */
export interface TurnHost {
	readonly subagents?: import('./piTasks').CliSubagentHost;
	text(delta: string): void;
	thinking(delta: string): void;
	toolStart(part: ToolPart): void;
	toolUpdate(part: ToolPart): void;
	requestApproval(part: ToolPart): Promise<Approval>;
	/** Absolute path and its content before the CLI changed it (undefined = file did not exist). */
	fileOriginal(absPath: string, contentBefore: string | undefined): void;
	fileChanged(absPath: string): void;
	/** vscode.Uri.file(absPath).toString(), so edit parts line up with pending edits. */
	uri(absPath: string): string;
	usage(u: { inputTokens: number; outputTokens: number }): void;
}

export type LiveSteer = (message: string, images: readonly { mediaType: string; data: string }[]) => Promise<void>;

export interface CliToolHost {
	setSteer?(send: LiveSteer | undefined): void;
	readonly schemas: readonly ToolSchema[];
	execute(call: { readonly id: string; readonly name: string; readonly args: Record<string, unknown> }): Promise<{
		readonly text: string;
		readonly error?: string;
		readonly images?: readonly { readonly mediaType: string; readonly data: string }[];
	}>;
}

export interface RunOptions {
	binary: string;
	version?: string;
	model: string;
	mode: ChatMode;
	prompt: string;
	images?: { mediaType: string; data: string }[];
	cwd: string;
	sessionId?: string;
	autoRun: AutoRun;
	/** From the chat box; Auto leaves the CLI's own default. */
	effort?: import('../shared/protocol').Effort;
	commandAllowlist: string[];
	/** The user's denylist; commands matching it always ask. */
	commandDenylist?: string[];
	extraArgs: string[];
	/** Environment for the child (login shell PATH merged in). */
	env: NodeJS.ProcessEnv;
	signal: AbortSignal;
	host: TurnHost;
	/** Debug/test hook: every raw stdout line of the CLI. */
	rawLog?: (line: string) => void;
	/** Absolute path of dist/permissionServer.js; undefined when not bundled. */
	permissionServerPath?: string;
	hostTools?: CliToolHost;
}

export interface RunResult {
	sessionId?: string;
	stopReason: 'done' | 'aborted' | 'error';
	error?: string;
}

export const MODE_READONLY = (mode: ChatMode): boolean => mode === 'ask' || mode === 'plan' || mode === 'help';
