import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

const APPLE_API = 'https://api.appstoreconnect.apple.com';
const ADS_API = 'https://api.ads.apple.com';
const ADS_TOKEN = 'https://appleid.apple.com/auth/oauth2/token';

export interface Config {
  keyId: string;
  issuerId: string;
  privateKey: string;
  baseUrl: string;
}

const ConfigFile = z.object({
  keyId: z.string().min(1),
  issuerId: z.string().min(1),
  keyFile: z.string().optional(),
});

export interface AdsConfig {
  clientId: string;
  teamId: string;
  keyId: string;
  privateKey: string;
  adAccountId?: number;
  baseUrl: string;
  tokenUrl: string;
}

const AdsConfigFile = z.object({
  clientId: z.string().min(1),
  teamId: z.string().min(1),
  keyId: z.string().min(1),
  adAccountId: z.number().int().positive().optional(),
  keyFile: z.string().optional(),
});

export function configDir(): string {
  return process.env.APPSTORECONNECT_CONFIG_DIR ?? join(homedir(), '.config', 'appstoreconnect-mcp');
}

/** Reads the key and its IDs. Called on first use, so the server can start before setup is finished. */
export function loadConfig(dir = configDir()): Config {
  const file = join(dir, 'config.json');
  const parsed = ConfigFile.safeParse(readJson(file, `Not set up yet: ${file} is missing. Follow "Set up your key" in the README.`));
  if (!parsed.success) throw new Error(`${file} needs "keyId" and "issuerId".`);

  const { keyId, issuerId, keyFile } = parsed.data;
  const privateKey = readPrivateFile(join(dir, keyFile ?? `AuthKey_${keyId}.p8`));
  return { keyId, issuerId, privateKey, baseUrl: address('APPSTORECONNECT_API_URL', APPLE_API) };
}

/** Apple Ads has its own login. Only the keyword tools need it, so it is read when one of them is first used. */
export function loadAdsConfig(dir = configDir()): AdsConfig {
  const file = join(dir, 'apple-ads.json');
  const parsed = AdsConfigFile.safeParse(readJson(file, `Apple Ads is not set up: ${file} is missing. Follow "Set up Apple Ads" in the README.`));
  if (!parsed.success) throw new Error(`${file} needs "clientId", "teamId" and "keyId", and "adAccountId" must be a number if given.`);

  const { keyFile, ...ids } = parsed.data;
  return {
    ...ids,
    privateKey: readPrivateFile(join(dir, keyFile ?? 'apple-ads-private-key.pem')),
    baseUrl: address('APPLE_ADS_API_URL', ADS_API),
    tokenUrl: address('APPLE_ADS_TOKEN_URL', ADS_TOKEN),
  };
}

function readJson(file: string, missing: string): unknown {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    throw new Error(missing);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${file} is not valid JSON.`);
  }
}

function readPrivateFile(path: string): string {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new Error(`The key file ${path} is missing.`);
  }
  if (process.platform !== 'win32' && mode & 0o077) {
    throw new Error(`Other users on this computer can read ${path}. Run: chmod 600 "${path}"`);
  }
  return readFileSync(path, 'utf8');
}

/** Tests point the server at a fake API on this computer. Any other address is refused, so a key can't be sent elsewhere. */
function address(variable: string, real: string): string {
  const override = process.env[variable];
  if (!override) return real;
  if (new URL(override).hostname !== '127.0.0.1') throw new Error(`${variable} may only point at 127.0.0.1.`);
  return override.replace(/\/$/, '');
}
