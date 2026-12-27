import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export interface Config {
  email: string;
  keyId?: string;
  privateKey: string;
  tokenUrl: string;
  publisherUrl: string;
  reportingUrl: string;
}

const KeyFile = z.object({
  type: z.literal('service_account'),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  private_key_id: z.string().optional(),
});

export function configDir(): string {
  return process.env.GOOGLEPLAY_CONFIG_DIR ?? join(homedir(), '.config', 'googleplayconsole-mcp');
}

/** Reads the service account key. Called on first use, so the server can start before setup is finished. */
export function loadConfig(dir = configDir()): Config {
  const file = join(dir, 'service-account.json');
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new Error(`Not set up yet: ${file} is missing. Follow "Add your key" in the README.`);
  }
  if (process.platform !== 'win32' && mode & 0o077) {
    throw new Error(`Other users on this computer can read ${file}. Run: chmod 600 "${file}"`);
  }

  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
  const parsed = KeyFile.safeParse(json);
  if (!parsed.success) throw new Error(`${file} is not a service account key. Download a JSON key for the service account.`);

  const { client_email, private_key, private_key_id } = parsed.data;
  return { email: client_email, keyId: private_key_id, privateKey: private_key, ...addresses() };
}

/**
 * The addresses are fixed here, not taken from the key file.
 * Tests point them at a fake on this computer. Any other address is refused, so a key can't be sent elsewhere.
 */
function addresses(): Pick<Config, 'tokenUrl' | 'publisherUrl' | 'reportingUrl'> {
  const override = process.env.GOOGLEPLAY_API_URL?.replace(/\/$/, '');
  if (!override) {
    return {
      tokenUrl: 'https://oauth2.googleapis.com/token',
      publisherUrl: 'https://androidpublisher.googleapis.com',
      reportingUrl: 'https://playdeveloperreporting.googleapis.com',
    };
  }
  if (new URL(override).hostname !== '127.0.0.1') throw new Error('GOOGLEPLAY_API_URL may only point at 127.0.0.1.');
  return { tokenUrl: `${override}/token`, publisherUrl: override, reportingUrl: override };
}
