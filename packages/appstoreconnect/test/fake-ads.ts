/** A small stand-in for Apple's login and the two Apple Ads queries the server makes. */
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

const TERMS = [
  { countryOrRegion: 'US', genre: 'LIFESTYLE', searchTerm: 'memory box', rankInGenre: 1, searchPopularityInGenre: 90, searchPopularity1to100: 60, searchPopularity1to5: 4 },
  { countryOrRegion: 'US', genre: 'PHOTO_VIDEO', searchTerm: 'ticket maker', rankInGenre: 2, searchPopularityInGenre: 70, searchPopularity1to100: 55, searchPopularity1to5: 3 },
  { countryOrRegion: 'VN', genre: 'LIFESTYLE', searchTerm: 've ky niem', rankInGenre: 1, searchPopularityInGenre: 80, searchPopularity1to100: 40, searchPopularity1to5: 3 },
];

export class FakeAppleAds {
  url = '';
  accounts = [{ id: 555, name: 'Studio' }];
  logins = 0;
  /** Every API request after login. */
  requests: { key: string; context?: string; body: any }[] = [];
  refuseLogin = false;
  /** Lets a test make a request fail: return a status for "METHOD /path". */
  fail: (key: string) => number | undefined = () => undefined;
  #server: Server | undefined;

  reset(): void {
    this.accounts = [{ id: 555, name: 'Studio' }];
    this.logins = 0;
    this.requests = [];
    this.refuseLogin = false;
    this.fail = () => undefined;
  }

  env(): Record<string, string> {
    return { APPLE_ADS_API_URL: this.url, APPLE_ADS_TOKEN_URL: `${this.url}/auth/oauth2/token` };
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => void this.#handle(req).then(
      ([status, body]) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      },
      error => {
        res.writeHead(500);
        res.end(String(error));
      },
    ));
    await new Promise<void>(done => this.#server!.listen(0, '127.0.0.1', done));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.#server?.closeAllConnections();
    this.#server?.close();
  }

  async #handle(req: IncomingMessage): Promise<[number, unknown]> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const key = `${req.method} ${req.url}`;

    if (key === 'POST /auth/oauth2/token') {
      const form = new URLSearchParams(raw);
      if (this.refuseLogin || !validSecret(form)) return [400, { error: 'invalid_client' }];
      return [200, { access_token: `token-${++this.logins}`, token_type: 'Bearer', expires_in: 3600, scope: 'searchadsorg' }];
    }
    if (req.headers.authorization !== `Bearer token-${this.logins}`) return [401, { code: 'UNAUTHORIZED' }];
    const body = raw ? JSON.parse(raw) : undefined;
    this.requests.push({ key, context: req.headers['x-ap-context'] as string | undefined, body });
    const failure = this.fail(key);
    if (failure) return [failure, { code: 'INVALID_ARGUMENT', message: 'Apple says why.', details: [{ message: 'And in detail.' }] }];

    if (key === 'GET /v1/acls') return [200, { result: { acls: this.accounts.map(adAccount => ({ adAccount, roles: ['API Account Read Only'] })) } }];
    const value = (field: string) => body.filters.find((f: any) => f.field === field)?.value;
    if (key === 'POST /v1/insights/apps/search-term-popularity/query') {
      const rows = TERMS.filter(
        t => t.countryOrRegion === value('countryOrRegion') && (!value('genre') || t.genre === value('genre')) && t.searchTerm.includes(value('searchTerm') ?? ''),
      );
      return [200, { result: { rows }, pagination: body.pagination }];
    }
    if (key === 'POST /v1/suggestions/keywords/query') {
      // Seen live: Apple refuses a sort on popularity, and gives its own order.
      if (body.sorting) return [400, { code: 'INVALID_FIELD_ATTRIBUTE', message: "Field 'popularity' is not queryable" }];
      // Seen live: only the first word counts, and the country changes nothing.
      const word: string = value('terms')?.[0] ?? 'journal';
      return [200, { result: [{ text: `${word} app`, popularity: 40 }, { text: `${word} book`, popularity: 70 }] }];
    }
    return [404, { code: 'NOT_FOUND' }];
  }
}

function validSecret(form: URLSearchParams): boolean {
  const [head, claims, signature] = form.get('client_secret')?.split('.') ?? [];
  if (!head || !claims || !signature) return false;
  const { iss, sub, aud, iat, exp } = JSON.parse(Buffer.from(claims, 'base64url').toString());
  const { kid, alg } = JSON.parse(Buffer.from(head, 'base64url').toString());
  const signed = verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  return (
    signed && alg === 'ES256' && kid === 'ads-key' && iss === 'ads-team' && sub === 'ads-client' && aud === 'https://appleid.apple.com' &&
    exp - iat < 180 * 86_400 && exp * 1000 > Date.now() &&
    form.get('grant_type') === 'client_credentials' && form.get('client_id') === 'ads-client' && form.get('scope') === 'searchadsorg'
  );
}
