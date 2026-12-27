import type { CallToolResult, McpServer, ServerContext, ToolAnnotations } from '@modelcontextprotocol/server';
import type { AppleAds } from './ads.ts';
import type { AppStoreConnect } from './client.ts';

export interface Deps {
  server: McpServer;
  api: AppStoreConnect;
  ads: AppleAds;
}

export const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
/** Changes a draft that only the team sees. */
export const DRAFT: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
/** Can reach the public or remove something; asks on a form first. */
export const PUBLIC: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

const MAX_OUTPUT = 80_000;

export function result(value: unknown, isError = false): CallToolResult {
  let text = JSON.stringify(value, null, 1);
  if (text.length > MAX_OUTPUT) text = `${text.slice(0, MAX_OUTPUT)}\n… cut here: ${text.length} characters in all. Ask for less, for example with a limit or a filter.`;
  return { content: [{ type: 'text', text }], isError };
}

export function progress(ctx: ServerContext): ((done: number, total: number) => Promise<void>) | undefined {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  return (done, total) => ctx.mcpReq.notify({ method: 'notifications/progress', params: { progressToken, progress: done, total } });
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
