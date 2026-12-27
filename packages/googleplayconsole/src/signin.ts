import { createPrivateKey, sign } from 'node:crypto';

/** A service account's key, and where to sign in with it. */
export interface Key {
  email: string;
  keyId?: string;
  privateKey: string;
  tokenUrl: string;
}

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const READ_ATTEMPTS = 3;

/** Signs in as a service account and keeps the token until shortly before it expires. */
export class SignIn {
  #load: () => Key;
  #scope: string;
  #token: { value: string; expires: number } | undefined;

  constructor(load: () => Key, scope: string) {
    this.#load = load;
    this.#scope = scope;
  }

  async token(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.#token && this.#token.expires - now > 60) return this.#token.value;
    const key = this.#load();
    const assertion = signedRequest(key, this.#scope, now);
    const answer = await withRetry(async () => {
      const res = await fetch(key.tokenUrl, {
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

/** A request for a token, signed with the service account's key. The key itself is never sent. */
function signedRequest({ email, keyId, privateKey, tokenUrl }: Key, scope: string, now: number): string {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const head = encode({ alg: 'RS256', typ: 'JWT', kid: keyId });
  const claims = encode({ iss: email, scope, aud: tokenUrl, iat: now, exp: now + 3600 });
  const signature = sign('sha256', Buffer.from(`${head}.${claims}`), createPrivateKey(privateKey));
  return `${head}.${claims}.${signature.toString('base64url')}`;
}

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

function signInReason(text: string): string {
  try {
    const { error, error_description } = JSON.parse(text) as { error?: string; error_description?: string };
    return [error, error_description].filter(Boolean).join(': ');
  } catch {
    return '';
  }
}
