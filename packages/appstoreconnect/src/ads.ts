import { ApiError, signJwt, withRetry } from './client.ts';
import type { AdsConfig } from './config.ts';

export interface Filter {
  field: string;
  operator: string;
  value: string | string[];
}

export interface PopularityRow {
  genre: string;
  searchTerm: string;
  rankInGenre?: number;
  searchPopularityInGenre?: number;
  searchPopularity1to100?: number;
  searchPopularity1to5?: number;
}

interface AdAccount {
  id: number;
  name: string;
}

/**
 * Reads keyword data from the Apple Ads Platform API.
 * It only knows the two queries below, so it has no way to create a campaign or spend money.
 */
export class AppleAds {
  #load: () => AdsConfig;
  #config: AdsConfig | undefined;
  #token: { value: string; expires: number } | undefined;
  #account: number | undefined;

  constructor(load: () => AdsConfig) {
    this.#load = load;
  }

  searchTermPopularity(body: object): Promise<{ result?: { rows?: PopularityRow[] } }> {
    return this.#query('/v1/insights/apps/search-term-popularity/query', body);
  }

  keywordSuggestions(body: object): Promise<{ result?: { text: string; popularity: number }[] }> {
    return this.#query('/v1/suggestions/keywords/query', body);
  }

  async #query(path: string, body: object): Promise<any> {
    const config = (this.#config ??= this.#load());
    const account = await this.#adAccount(config);
    return this.#send(config, path, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', 'x-ap-context': `adAccountId=${account}` } });
  }

  async #adAccount(config: AdsConfig): Promise<number> {
    if (config.adAccountId) return config.adAccountId;
    if (this.#account) return this.#account;
    const { result } = (await this.#send(config, '/v1/acls', { method: 'GET', headers: {} })) as { result?: { acls?: { adAccount: AdAccount }[] } };
    const accounts = (result?.acls ?? []).map(a => a.adAccount);
    if (accounts.length === 1) return (this.#account = accounts[0]!.id);
    if (!accounts.length) throw new Error('This Apple Ads API user can see no ad account. Check the invitation in Apple Ads.');
    const names = accounts.map(a => `${a.name} (${a.id})`).join(', ');
    throw new Error(`This Apple Ads API user can see several ad accounts: ${names}. Put one number in apple-ads.json as "adAccountId".`);
  }

  /** Every request here only reads, so it is safe to repeat when Apple is busy. */
  #send(config: AdsConfig, path: string, request: { method: string; body?: string; headers: Record<string, string> }): Promise<any> {
    return withRetry(async () => {
      const token = await this.#bearer(config);
      const res = await fetch(config.baseUrl + path, { ...request, headers: { ...request.headers, authorization: `Bearer ${token}`, accept: 'application/json' } });
      const text = await res.text();
      if (!res.ok) throw new ApiError(res.status, describeError(res.status, text));
      try {
        return JSON.parse(text);
      } catch {
        throw new Error('Apple Ads sent something other than JSON.');
      }
    });
  }

  /** Trades a short-lived secret, signed with your key, for an access token that lasts an hour. */
  async #bearer(config: AdsConfig): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (this.#token && this.#token.expires - now > 60) return this.#token.value;
    const secret = signJwt(
      { alg: 'ES256', kid: config.keyId },
      { iss: config.teamId, sub: config.clientId, aud: 'https://appleid.apple.com', iat: now, exp: now + 10 * 60 },
      config.privateKey,
    );
    const res = await fetch(config.tokenUrl, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: config.clientId, client_secret: secret, scope: 'searchadsorg' }),
    });
    if (!res.ok) throw new ApiError(res.status, `Apple refused the Apple Ads login (${res.status}). Check clientId, teamId, keyId and the private key.`);
    const { access_token, expires_in } = (await res.json()) as { access_token: string; expires_in: number };
    this.#token = { value: access_token, expires: now + expires_in };
    return access_token;
  }
}

function describeError(status: number, text: string): string {
  let details: (string | undefined)[] = [];
  try {
    const body = JSON.parse(text);
    const error = (body.error ?? body) as { message?: string; details?: { message?: string }[] };
    details = [error.message, ...(error.details ?? []).map(d => d.message)];
  } catch {
    // Not Apple's error format; the status alone has to do.
  }
  const hint =
    status === 401 ? ' Check the Apple Ads IDs and private key.'
    : status === 403 ? " The API user's role or ad account may not allow this."
    : status === 429 ? ' Apple is limiting requests; try again later.'
    : '';
  return `Apple Ads refused this (${status}). ${details.filter(Boolean).join(' ')}${hint}`.replace(/\s+/g, ' ').trim();
}
