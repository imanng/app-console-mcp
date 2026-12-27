import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { FakeAppStoreConnect, privateKey } from './fake-api.ts';

export const ERAS = ['2025', '2026'] as const;
export type Era = (typeof ERAS)[number];
export type Answer = 'yes' | 'no' | 'decline' | 'closed';

export interface Connection {
  client: Client;
  /** The text of every form the server showed. */
  forms: string[];
  /** How the person answers the next forms. */
  answer: Answer;
  /** Runs while a form is open, to change things behind the server's back. */
  meanwhile: (() => void) | undefined;
  call(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean; json: any }>;
  close(): Promise<void>;
}

export function configDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'asc-mcp-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ keyId: 'KEY123', issuerId: 'issuer-1' }));
  const keyFile = join(dir, 'AuthKey_KEY123.p8');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  chmodSync(keyFile, 0o600);
  return dir;
}

export async function connect(api: FakeAppStoreConnect, { era = '2026', forms = true, dir, env }: { era?: Era; forms?: boolean; dir?: string; env?: Record<string, string> } = {}): Promise<Connection> {
  const config = dir ?? configDir();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../bin.js', import.meta.url))],
    env: { ...getDefaultEnvironment(), APPSTORECONNECT_API_URL: api.url, APPSTORECONNECT_CONFIG_DIR: config, ...env },
    stderr: 'inherit',
  });
  const client = new Client(
    { name: 'test', version: '1' },
    { capabilities: forms ? { elicitation: { form: {} } } : {}, versionNegotiation: { mode: era === '2025' ? 'legacy' : 'auto' } },
  );
  const connection: Connection = {
    client,
    forms: [],
    answer: 'yes',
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
      if (!dir) rmSync(config, { recursive: true, force: true });
    },
  };
  if (forms) {
    client.setRequestHandler('elicitation/create', async request => {
      connection.forms.push(request.params.message);
      connection.meanwhile?.();
      if (connection.answer === 'closed') return { action: 'cancel' };
      if (connection.answer === 'decline') return { action: 'decline' };
      return { action: 'accept', content: { answer: connection.answer === 'yes' ? 'Yes, do it' : 'No, stop' } };
    });
  }
  await client.connect(transport);
  return connection;
}
