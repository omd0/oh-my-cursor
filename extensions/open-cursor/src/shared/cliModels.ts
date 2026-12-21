/*---------------------------------------------------------------------------------------------
 *  OpenCursor. MIT License.
 *--------------------------------------------------------------------------------------------*/

import type { CliAgentId } from '../cliAgents/types';

export type EditorCliAgent = Extract<CliAgentId, 'codex' | 'pi'>;

export function isEditorCliAgent(id: string): id is EditorCliAgent {
	return id === 'codex' || id === 'pi';
}

export function cliModelId(agent: CliAgentId, model: string): string {
	return `cli:${agent}/${model}`;
}
