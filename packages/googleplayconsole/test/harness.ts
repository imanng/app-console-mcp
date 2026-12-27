import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeGooglePlay, privateKey } from './fake-api.ts';

export const ERAS = ['2025', '2026'] as const;
export type Era = (typeof ERAS)[number];
export type Answer = 'yes' | 'no' | 'decline' | 'closed';

export interface Form {
  message: string;
  fields: string[];
}

export interface Connection {
  client: Client;
  forms: Form[];
  /** How the person answers the next forms. */
  answer: Answer;
  /** What they pick for the track and AI questions when they answer. */
  picks: { track: string; ai: string };
  /** Runs while a form is open, to change things behind the server's back. */
  meanwhile: (() => void) | undefined;
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean; json: any }>;
  close(): Promise<void>;
}

export function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-mcp-'));
  const file = join(dir, 'service-account.json');
  writeFileSync(
    file,
    JSON.stringify({
      type: 'service_account',
      client_email: 'robot@example.iam.gserviceaccount.com',
      private_key_id: 'kid1',
      private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      token_uri: 'https://elsewhere.example/token',
    }),
  );
  chmodSync(file, 0o600);
  return dir;
}

export function transport(api: FakeGooglePlay, dir: string): StdioClientTransport {
  return new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin.js', import.meta.url))],
    env: { ...getDefaultEnvironment(), GOOGLEPLAY_API_URL: api.url, GOOGLEPLAY_CONFIG_DIR: dir },
    stderr: 'inherit',
  });
}

export async function connect(api: FakeGooglePlay, { era = '2026', forms = true, dir = configDir() }: { era?: Era; forms?: boolean; dir?: string } = {}): Promise<Connection> {
  const client = new Client(
    { name: 'test', version: '1' },
    { capabilities: forms ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: era === '2025' ? 'legacy' : 'auto' } },
  );
  const connection: Connection = {
    client,
    forms: [],
    answer: 'yes',
    picks: { track: 'qa', ai: 'Not made with AI' },
    meanwhile: undefined,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      const text = (res.content as { text: string }[]).map(c => c.text).join('\n');
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {}
      return { text, json, isError: Boolean(res.isError) };
    },
    async close() {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  if (forms) {
    client.setRequestHandler('elicitation/create', async request => {
      const params = request.params as { message: string; requestedSchema: { properties: Record<string, unknown> } };
      const fields = Object.keys(params.requestedSchema.properties);
      connection.forms.push({ message: params.message, fields });
      connection.meanwhile?.();
      if (connection.answer === 'closed') return { action: 'cancel' };
      if (connection.answer === 'decline') return { action: 'decline' };
      const yes = connection.answer === 'yes';
      const values: Record<string, string> = {
        answer: yes ? 'Yes, do it' : 'No, stop',
        track: yes ? connection.picks.track : 'No, stop',
        ai: connection.picks.ai,
      };
      return { action: 'accept', content: Object.fromEntries(fields.map(f => [f, values[f]!])) };
    });
  }
  await client.connect(transport(api, dir));
  return connection;
}
