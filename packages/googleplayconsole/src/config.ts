import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { Key } from './signin.ts';

export interface Config extends Key {
  publisherUrl: string;
  reportingUrl: string;
}

export interface AdsConfig extends Key {
  adsUrl: string;
  /** The Google Ads account to ask as: 10 digits. */
  customerId: string;
  /** The manager account, when the service account was added there instead. */
  loginCustomerId?: string;
}

const KeyFile = z.object({
  type: z.literal('service_account'),
  client_email: z.string().min(1),
  private_key: z.string().min(1),
  private_key_id: z.string().optional(),
});

const customerId = z
  .string()
  .transform(id => id.replace(/[-\s]/g, ''))
  .pipe(z.string().regex(/^\d{10}$/));

const AdsSettings = z.object({
  customerId,
  loginCustomerId: customerId.optional(),
  keyFile: z.string().min(1).default('ads-service-account.json'),
});

export function configDir(): string {
  return process.env.GOOGLEPLAY_CONFIG_DIR ?? join(homedir(), '.config', 'googleplayconsole-mcp');
}

/** Reads the service account key. Called on first use, so the server can start before setup is finished. */
export function loadConfig(dir = configDir()): Config {
  const { publisherUrl, reportingUrl, tokenUrl } = addresses();
  return { ...readKey(join(dir, 'service-account.json'), 'Add your key'), tokenUrl, publisherUrl, reportingUrl };
}

/** Reads the Google Ads settings and their own key. Only `keyword_ideas` needs them, and it needs nothing else. */
export function loadAdsConfig(dir = configDir()): AdsConfig {
  const file = join(dir, 'config.json');
  let json: { googleAds?: unknown } | null;
  try {
    json = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(`${file} is not valid JSON.`);
    json = null;
  }
  if (!json?.googleAds) throw new Error(`Keyword ideas are not set up yet: ${file} has no "googleAds" settings. Follow "Set up keyword ideas" in the README.`);
  const parsed = AdsSettings.safeParse(json.googleAds);
  if (!parsed.success) {
    throw new Error(`"googleAds" in ${file} is not right. It needs "customerId", the 10-digit number of your Google Ads account in quotes, and "loginCustomerId" only for a manager account.`);
  }
  const { keyFile, ...ids } = parsed.data;
  const { tokenUrl, adsUrl } = addresses();
  return { ...readKey(resolve(dir, keyFile), 'Set up keyword ideas'), ...ids, tokenUrl, adsUrl };
}

function readKey(file: string, section: string): Omit<Key, 'tokenUrl'> {
  let mode: number;
  try {
    mode = statSync(file).mode;
  } catch {
    throw new Error(`Not set up yet: ${file} is missing. Follow "${section}" in the README.`);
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
  return { email: client_email, keyId: private_key_id, privateKey: private_key };
}

/**
 * The addresses are fixed here, not taken from the key file.
 * Tests point them at a fake on this computer. Any other address is refused, so a key can't be sent elsewhere.
 */
function addresses(): Pick<Config & AdsConfig, 'tokenUrl' | 'publisherUrl' | 'reportingUrl' | 'adsUrl'> {
  const override = process.env.GOOGLEPLAY_API_URL?.replace(/\/$/, '');
  if (!override) {
    return {
      tokenUrl: 'https://oauth2.googleapis.com/token',
      publisherUrl: 'https://androidpublisher.googleapis.com',
      reportingUrl: 'https://playdeveloperreporting.googleapis.com',
      adsUrl: 'https://googleads.googleapis.com',
    };
  }
  if (new URL(override).hostname !== '127.0.0.1') throw new Error('GOOGLEPLAY_API_URL may only point at 127.0.0.1.');
  return { tokenUrl: `${override}/token`, publisherUrl: override, reportingUrl: override, adsUrl: override };
}
