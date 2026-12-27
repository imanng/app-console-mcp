import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type CallToolResult,
  type ClientCapabilities,
  type InputRequiredResult,
  type McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';

const YES = 'Yes, do it';
const NO = 'No, stop';
const MAX_MESSAGE = 3900; // Claude cuts form messages at 4,000 characters.

export interface Question {
  name: string;
  title: string;
  choices: string[];
}

export interface Change {
  /** What the person reads, one fact per line. */
  lines: string[];
  /** Everything that will be sent, so that a yes covers exactly this and nothing else. */
  exact: unknown;
  /** Extra questions that only the person may answer. */
  questions?: Question[];
}

export type Stop = CallToolResult | InputRequiredResult;
export type Answered = { stop: Stop } | { stop?: undefined; answers: Record<string, string> };

interface Pending {
  id: string;
  fingerprint: string;
}

const codec = createRequestStateCodec<Pending>({ key: randomBytes(32), ttlSeconds: 30 * 60 });
const used = new Set<string>();

/** Checks that a form's answer belongs to a form this server sent. Pass to `ServerOptions.requestState`. */
export const verifyRequestState = codec.verify;

/**
 * Asks the person to approve a change on a form that Claude can't fill in.
 * Returns their answers once they said yes. Otherwise `stop` is what the tool must return instead of acting.
 */
export async function confirm(server: McpServer, ctx: ServerContext, change: Change): Promise<Answered> {
  const asked = await showForm(server, ctx, {
    ...change,
    questions: [{ name: 'answer', title: 'Go ahead?', choices: [YES, NO] }, ...(change.questions ?? [])],
  });
  if (asked.stop) return asked;
  return asked.answers.answer === YES ? asked : { stop: refuse('The person said no.') };
}

/** Asks the person to pick something the server can't work out. Choosing "No, stop" or closing the form does nothing. */
export async function choose(server: McpServer, ctx: ServerContext, change: Change, question: Question): Promise<Answered> {
  const asked = await showForm(server, ctx, { ...change, questions: [{ ...question, choices: [...question.choices, NO] }] });
  if (asked.stop) return asked;
  return asked.answers[question.name] === NO ? { stop: refuse('The person said no.') } : asked;
}

async function showForm(server: McpServer, ctx: ServerContext, change: Change & { questions: Question[] }): Promise<Answered> {
  const message = change.lines.join('\n');
  if (message.length > MAX_MESSAGE) return { stop: refuse('The change is too long to show on one form. Split it into smaller changes.') };
  if (!canShowForm(server, ctx)) {
    return { stop: refuse("This change needs the person's yes on a form, and this app can't show one. Ask them to do it from an app that can, such as Claude Code on their Mac.") };
  }

  const fingerprint = createHash('sha256').update(JSON.stringify([message, change.exact])).digest('hex');
  const pending = ctx.mcpReq.requestState<Pending>();
  if (!pending) {
    return {
      stop: inputRequired({
        requestState: await codec.mint({ id: randomUUID(), fingerprint }, ctx),
        inputRequests: {
          form: inputRequired.elicit({
            message,
            requestedSchema: {
              type: 'object',
              properties: Object.fromEntries(change.questions.map(q => [q.name, { type: 'string' as const, title: q.title, enum: q.choices }])),
              required: change.questions.map(q => q.name),
            },
          }),
        },
      }),
    };
  }

  const response = inputResponse(ctx.mcpReq.inputResponses, 'form');
  if (response.kind !== 'elicit' || response.action === 'cancel') return { stop: refuse('The form was not answered.') };
  if (used.has(pending.id)) return { stop: refuse('That form was already used once.') };
  used.add(pending.id);
  if (response.action !== 'accept') return { stop: refuse('The person said no.') };

  const answers: Record<string, string> = {};
  for (const q of change.questions) {
    const value = response.content?.[q.name];
    if (typeof value !== 'string' || !q.choices.includes(value)) return { stop: refuse('The form was not fully answered.') };
    answers[q.name] = value;
  }
  if (pending.fingerprint !== fingerprint) return { stop: refuse('Something changed after the form was shown, so the yes no longer fits. Start again.') };
  return { answers };
}

function refuse(reason: string): CallToolResult {
  return { content: [{ type: 'text', text: `${reason} Nothing was changed.` }], isError: true };
}

function canShowForm(server: McpServer, ctx: ServerContext): boolean {
  // Newer clients say what they support on every call, older ones once when they connect.
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const perCall = envelope?.[CLIENT_CAPABILITIES_META_KEY] as ClientCapabilities | undefined;
  const capabilities = perCall ?? server.server.getClientCapabilities();
  const elicitation = capabilities?.elicitation;
  // An empty object means forms, from before links existed.
  return Boolean(elicitation && (elicitation.form || Object.keys(elicitation).length === 0));
}

/** Quotes text for a form: one line, no control characters, and marked when shortened. */
export function quote(text: string | null | undefined, max = 300): string {
  if (!text) return '(empty)';
  const clean = text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const chars = [...clean];
  return chars.length <= max ? `“${clean}”` : `“${chars.slice(0, max).join('')}…” (shortened, ${chars.length} characters in all)`;
}

/** Shows only the part of a text that changed, so that long texts fit on a form. */
export function showChange(before: string | null | undefined, after: string, max: number): string {
  if (!before) return `new text ${quote(after, max)}`;
  const a = [...before];
  const b = [...after];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const context = 20;
  const part = (chars: string[]) => {
    const from = Math.max(0, start - context);
    const to = Math.min(chars.length, chars.length - end + context);
    return (from > 0 ? '…' : '') + chars.slice(from, to).join('') + (to < chars.length ? '…' : '');
  };
  return `from ${quote(part(a), max)} to ${quote(part(b), max)}`;
}
