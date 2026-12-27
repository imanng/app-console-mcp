import { createPrivateKey, sign } from 'node:crypto';
import { open } from 'node:fs/promises';
import type { Config } from './config.ts';

export interface Ref {
  type: string;
  id: string;
}

export interface Resource extends Ref {
  // Apple's attributes differ per resource type; each tool reads only the ones it needs.
  attributes: Record<string, any>;
  relationships?: Record<string, { data?: Ref | Ref[] | null }>;
}

export interface Document<T = Resource> {
  data: T;
  included?: Resource[];
  links?: { next?: string };
}

export interface UploadOperation {
  method: string;
  url: string;
  offset: number;
  length: number;
  requestHeaders?: { name: string; value: string }[];
}

export type Query = Record<string, string | number | boolean | undefined>;

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const TOKEN_LIFETIME = 15 * 60; // Apple allows up to 20 minutes.
const READ_ATTEMPTS = 3;

export class AppStoreConnect {
  #load: () => Config;
  #config: Config | undefined;
  #token: { value: string; expires: number } | undefined;

  constructor(load: () => Config) {
    this.#load = load;
  }

  get<T = Resource>(path: string, query?: Query): Promise<Document<T>> {
    return this.#request('GET', path, { query });
  }

  post<T = Resource>(path: string, data: unknown): Promise<Document<T>> {
    return this.#request('POST', path, { body: { data } });
  }

  patch<T = Resource>(path: string, data: unknown): Promise<Document<T>> {
    return this.#request('PATCH', path, { body: { data } });
  }

  delete(path: string): Promise<unknown> {
    return this.#request('DELETE', path, {});
  }

  /** Follows Apple's paging until `max` items are read. */
  async list(path: string, query: Query = {}, max = 200): Promise<{ data: Resource[]; included: Resource[]; more: boolean }> {
    const data: Resource[] = [];
    const included: Resource[] = [];
    let page = await this.get<Resource[]>(path, { limit: Math.min(max, 200), ...query });
    for (;;) {
      data.push(...page.data);
      included.push(...(page.included ?? []));
      const next = page.links?.next;
      if (!next || data.length >= max) return { data: data.slice(0, max), included, more: Boolean(next) || data.length > max };
      const url = new URL(next);
      page = await this.get<Resource[]>(url.pathname, Object.fromEntries(url.searchParams));
    }
  }

  /** Sends each part of a file to the addresses Apple reserved for it. These requests never carry our token. */
  async upload(filePath: string, operations: UploadOperation[], onPart?: (done: number, total: number) => Promise<void>): Promise<void> {
    const file = await open(filePath, 'r');
    try {
      for (const [i, op] of operations.entries()) {
        const url = new URL(op.url);
        if (url.protocol !== 'https:' && url.hostname !== '127.0.0.1') throw new Error('Apple returned an upload address that is not https.');
        const body = Buffer.alloc(op.length);
        const { bytesRead } = await file.read(body, 0, op.length, op.offset);
        if (bytesRead !== op.length) throw new Error(`${filePath} changed while it was being uploaded.`);
        const headers = Object.fromEntries((op.requestHeaders ?? []).map(h => [h.name, h.value]));
        await withRetry(async () => {
          const res = await fetch(url, { method: op.method, headers, body });
          if (!res.ok) throw new ApiError(res.status, `Upload of part ${i + 1} of ${operations.length} failed (${res.status}).`);
        });
        await onPart?.(i + 1, operations.length);
      }
    } finally {
      await file.close();
    }
  }

  async #request(method: string, path: string, { query, body }: { query?: Query; body?: unknown }): Promise<any> {
    const config = (this.#config ??= this.#load());
    const url = new URL(config.baseUrl + path);
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));

    const send = async () => {
      const res = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${this.#bearer(config)}`,
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      if (!res.ok) throw new ApiError(res.status, describeError(res.status, text));
      if (!text) return {};
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('Apple sent something other than JSON for this path.');
      }
    };
    // A write is never repeated: if its answer was lost, it may already have happened.
    return method === 'GET' ? withRetry(send) : send();
  }

  #bearer(config: Config): string {
    const now = Math.floor(Date.now() / 1000);
    if (!this.#token || this.#token.expires - now < 60) {
      this.#token = { value: createToken(config, now), expires: now + TOKEN_LIFETIME };
    }
    return this.#token.value;
  }
}

function createToken({ keyId, issuerId, privateKey }: Config, now: number): string {
  return signJwt({ alg: 'ES256', kid: keyId, typ: 'JWT' }, { iss: issuerId, iat: now, exp: now + TOKEN_LIFETIME, aud: 'appstoreconnect-v1' }, privateKey);
}

export function signJwt(header: object, payload: object, privateKey: string): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode(header)}.${encode(payload)}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey(privateKey), dsaEncoding: 'ieee-p1363' });
  return `${unsigned}.${signature.toString('base64url')}`;
}

/** Repeats a read that Apple could not answer just now. */
export async function withRetry<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const temporary = error instanceof ApiError ? error.status === 429 || error.status >= 500 : error instanceof TypeError;
      if (!temporary || attempt === READ_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
    }
  }
}

function describeError(status: number, text: string): string {
  let details: string[] = [];
  try {
    const { errors } = JSON.parse(text) as { errors: { title?: string; detail?: string; meta?: { associatedErrors?: Record<string, { detail?: string }[]> } }[] };
    details = errors.flatMap(e => [
      e.detail ?? e.title ?? '',
      // Apple hides the useful reasons for a refused submission in here.
      ...Object.values(e.meta?.associatedErrors ?? {}).flat().map(a => a.detail ?? ''),
    ]);
  } catch {
    // Not Apple's error format; the status alone has to do.
  }
  const hint =
    status === 401 ? ' Check the key ID, issuer ID and key file.'
    : status === 403 ? " The key's role may not allow this."
    : status === 429 ? ' Apple is limiting requests; try again later.'
    : '';
  return `App Store Connect refused this (${status}). ${details.filter(Boolean).join(' ')}${hint}`.replace(/\s+/g, ' ').trim();
}
