import { createPrivateKey, sign } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import type { Config } from './config.ts';

export type Query = Record<string, string | number | boolean | undefined>;

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const SCOPES = 'https://www.googleapis.com/auth/androidpublisher https://www.googleapis.com/auth/playdeveloperreporting';
const READ_ATTEMPTS = 3;

interface Send {
  method: string;
  url: URL;
  headers?: Record<string, string>;
  body?: string | Buffer | Blob;
}

export class GooglePlay {
  #load: () => Config;
  #config: Config | undefined;
  #token: { value: string; expires: number } | undefined;

  constructor(load: () => Config) {
    this.#load = load;
  }

  /** Reads from the publisher API, or from the reporting API for its `/v1…` paths. */
  async get<T = any>(path: string, query?: Query): Promise<T> {
    const config = this.#settings();
    const base = path.startsWith('/v1') ? config.reportingUrl : config.publisherUrl;
    const url = address(base, path, query);
    return withRetry(() => this.#json({ method: 'GET', url }));
  }

  post<T = any>(path: string, body?: unknown, query?: Query): Promise<T> {
    return this.#write('POST', path, body, query);
  }

  put<T = any>(path: string, body: unknown): Promise<T> {
    return this.#write('PUT', path, body);
  }

  patch<T = any>(path: string, body: unknown): Promise<T> {
    return this.#write('PATCH', path, body);
  }

  delete(path: string): Promise<unknown> {
    return this.#write('DELETE', path);
  }

  /** Sends a small file, such as an image, in one request. */
  upload<T = any>(path: string, bytes: Buffer, contentType: string, query: Query = {}): Promise<T> {
    const url = address(this.#settings().publisherUrl, `/upload${path}`, { uploadType: 'media', ...query });
    return this.#json({ method: 'POST', url, headers: { 'content-type': contentType }, body: bytes });
  }

  /** Sends a large file with Google's resumable protocol: ask for an upload address, then send the bytes to it. */
  async uploadFile<T = any>(path: string, filePath: string): Promise<T> {
    const file = await openAsBlob(filePath, { type: 'application/octet-stream' });
    const base = this.#settings().publisherUrl;
    const started = await this.#send({
      method: 'POST',
      url: address(base, `/upload${path}`, { uploadType: 'resumable' }),
      headers: { 'x-upload-content-type': file.type, 'x-upload-content-length': String(file.size) },
    });
    const location = started.headers.get('location');
    if (!location) throw new Error('Google did not say where to upload the file.');
    const url = new URL(location);
    const google = url.protocol === 'https:' && url.hostname.endsWith('.googleapis.com');
    if (!google && url.origin !== new URL(base).origin) throw new Error('Google returned an upload address outside Google, so nothing was sent.');
    return this.#json({ method: 'PUT', url, headers: { 'content-type': file.type }, body: file });
  }

  #settings(): Config {
    return (this.#config ??= this.#load());
  }

  // A write is never repeated: if its answer was lost, it may already have happened.
  #write(method: string, path: string, body?: unknown, query?: Query): Promise<any> {
    const url = address(this.#settings().publisherUrl, path, query);
    return this.#json({
      method,
      url,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async #json(request: Send): Promise<any> {
    const text = await (await this.#send(request)).text();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw new Error('Google sent something other than JSON for this path.');
    }
  }

  async #send({ method, url, headers, body }: Send): Promise<Response> {
    const res = await fetch(url, {
      method,
      headers: { ...headers, authorization: `Bearer ${await this.#bearer()}`, accept: 'application/json' },
      body: body as RequestInit['body'],
      redirect: 'error',
    });
    if (!res.ok) throw new ApiError(res.status, describeError(res.status, await res.text()));
    return res;
  }

  async #bearer(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.#token && this.#token.expires - now > 60) return this.#token.value;
    const config = this.#settings();
    const assertion = signedRequest(config, now);
    const answer = await withRetry(async () => {
      const res = await fetch(config.tokenUrl, {
        method: 'POST',
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
        redirect: 'error',
      });
      const text = await res.text();
      if (!res.ok) throw new ApiError(res.status, `Google would not sign in with this key (${res.status}). ${signInReason(text)}`);
      return JSON.parse(text) as { access_token: string; expires_in: number };
    });
    this.#token = { value: answer.access_token, expires: now + answer.expires_in };
    return answer.access_token;
  }
}

function address(base: string, path: string, query: Query = {}): URL {
  const url = new URL(base + path);
  for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
  return url;
}

/** A request for a token, signed with the service account's key. The key itself is never sent. */
function signedRequest({ email, keyId, privateKey, tokenUrl }: Config, now: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'RS256', typ: 'JWT', kid: keyId });
  const claims = encode({ iss: email, scope: SCOPES, aud: tokenUrl, iat: now, exp: now + 3600 });
  const signature = sign('sha256', Buffer.from(`${head}.${claims}`), createPrivateKey(privateKey));
  return `${head}.${claims}.${signature.toString('base64url')}`;
}

async function withRetry<T>(run: () => Promise<T>): Promise<T> {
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

function signInReason(text: string): string {
  try {
    const { error, error_description } = JSON.parse(text) as { error?: string; error_description?: string };
    return [error, error_description].filter(Boolean).join(': ');
  } catch {
    return '';
  }
}

function describeError(status: number, text: string): string {
  let reason = '';
  try {
    reason = (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? '';
  } catch {
    // Not Google's error format; the status alone has to do.
  }
  const hint =
    status === 403 ? " Check the service account's permissions in Play Console under Users and permissions, and that the API is enabled."
    : status === 429 ? ' Google is limiting requests; try again later.'
    : /changesNotSentForReview/i.test(reason) ? " Google won't send this for review through the API. Make this change in Play Console."
    : /only releases with status draft/i.test(reason) ? " The app isn't published yet. Finish its first release in Play Console."
    : /in.?review/i.test(reason) ? ' Changes are already in review, and this would have cancelled that review. Wait for it to finish.'
    : '';
  return `Google Play refused this (${status}). ${reason}${hint}`.replace(/\s+/g, ' ').trim();
}
