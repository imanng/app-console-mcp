/** A small in-memory stand-in for Google Play, with edits that only take effect when committed. */
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });

export const PKG = 'com.example.stubby';

export interface State {
  tracks: { track: string; releases?: any[] }[];
  listings: Record<string, any>;
  /** By "language/type". */
  images: Record<string, { id: string; url: string; sha256: string; aiGeneratedState?: string }[]>;
  bundles: { versionCode: number; sha256: string }[];
  apks: { versionCode: number; binary: { sha256: string } }[];
}

export interface Review {
  reviewId: string;
  authorName: string;
  comments: any[];
}

function initialState(): State {
  return {
    tracks: [
      { track: 'production', releases: [{ name: '1.0', versionCodes: ['10'], status: 'completed' }] },
      { track: 'beta' },
      { track: 'alpha' },
      { track: 'qa', releases: [{ name: '1.1', versionCodes: ['11'], status: 'completed', releaseNotes: [{ language: 'en-US', text: 'Faster start' }] }] },
    ],
    listings: { 'en-US': { language: 'en-US', title: 'Stubby', shortDescription: 'Keeps your stubs', fullDescription: 'Old full description' } },
    images: {
      'en-US/phoneScreenshots': [
        { id: 'p1', url: 'https://img.example/p1', sha256: 'a1' },
        { id: 'p2', url: 'https://img.example/p2', sha256: 'a2' },
      ],
      'en-US/icon': [{ id: 'icon1', url: 'https://img.example/icon', sha256: 'a3' }],
    },
    bundles: [10, 11, 12].map(versionCode => ({ versionCode, sha256: `s${versionCode}` })),
    apks: [],
  };
}

function initialReviews(): Review[] {
  const at = { seconds: '1798000000' };
  return [
    { reviewId: 'gp:r1', authorName: 'Sam', comments: [{ userComment: { text: 'Crashes\tIt crashes on start.', starRating: 2, lastModified: at } }] },
    { reviewId: 'r2', authorName: 'Kim', comments: [{ userComment: { text: '\tLove it.', starRating: 5, lastModified: at } }, { developerComment: { text: 'Thank you!', lastModified: at } }] },
  ];
}

export type Answer = [number, unknown?, Record<string, string>?];

export class FakeGooglePlay {
  url = '';
  state: State = initialState();
  reviews: Review[] = initialReviews();
  apps = [
    { packageName: PKG, displayName: 'Stubby' },
    { packageName: 'com.example.stubbypro', displayName: 'Stubby Pro' },
  ];
  /** What reached the public: "commit" for each committed edit, "reply <id>" for each reply. */
  writes: string[] = [];
  /** Every request, as "METHOD /path?query". */
  requests: string[] = [];
  commits: URLSearchParams[] = [];
  tokens = 0;
  /** Each token, with who it is for and what it may be used for. */
  issued = new Map<string, { email: string; scope: string }>();
  tokenLifetime = 3600;
  uploads: { bytes: number; authorization?: string }[] = [];
  openEdits = new Map<string, State>();
  /** Lets a test make a request fail: return a status for "METHOD /path". */
  fail: (key: string) => number | { status: number; message: string } | undefined = () => undefined;
  /** Answers Google Ads requests. */
  ads: (req: IncomingMessage, path: string, raw: Buffer) => Answer = (_, path) => error(404, `The fake has no ${path}`);
  #server: Server | undefined;
  #next = 1;
  #session = new Map<string, { id: string; kind: 'bundles' | 'apks' }>();

  reset(): void {
    this.state = initialState();
    this.reviews = initialReviews();
    this.writes = [];
    this.requests = [];
    this.commits = [];
    this.uploads = [];
    this.openEdits.clear();
    this.tokenLifetime = 3600;
    this.fail = () => undefined;
  }

  releases(track: string): any[] {
    return this.state.tracks.find(t => t.track === track)?.releases ?? [];
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => void this.#handle(req).then(
      ([status, body, headers]) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(body === undefined ? '' : JSON.stringify(body));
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

  async #handle(req: IncomingMessage): Promise<Answer> {
    const url = new URL(req.url!, this.url);
    const path = decodeURIComponent(url.pathname);
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    if (path.startsWith('/v26/')) return this.ads(req, path, raw);

    if (path === '/token') return this.#token(new URLSearchParams(raw.toString()));
    this.requests.push(`${req.method} ${path}${url.search}`);
    const token = this.issued.get(req.headers.authorization?.replace('Bearer ', '') ?? '');
    if (!token?.scope.includes('/auth/androidpublisher')) return error(401, 'Bad token');
    const failure = this.fail(`${req.method} ${path}`);
    if (typeof failure === 'number') return error(failure, `Refused ${req.method} ${path}`);
    if (failure) return error(failure.status, failure.message);

    if (path === '/v1beta1/apps:search') {
      // Two pages, so that paging is exercised.
      const second = url.searchParams.get('pageToken') === 'two';
      return [200, { apps: this.apps.slice(second ? 1 : 0, second ? undefined : 1), ...(second ? {} : { nextPageToken: 'two' }) }];
    }

    if (path.startsWith('/upload-session/')) {
      const { id, kind } = this.#session.get(path)!;
      const edit = this.openEdits.get(id);
      if (!edit) return error(400, 'This edit is no longer open.');
      this.uploads.push({ bytes: raw.length, authorization: req.headers.authorization });
      const versionCode = Math.max(...[...edit.bundles, ...edit.apks].map(b => b.versionCode)) + 1;
      if (kind === 'apks') {
        const apk = { versionCode, binary: { sha256: 'new' } };
        edit.apks.push(apk);
        return [200, apk];
      }
      const bundle = { versionCode, sha256: 'new' };
      edit.bundles.push(bundle);
      return [200, bundle];
    }

    const match = /^(\/upload)?\/androidpublisher\/v3\/applications\/([^/]+)\/(.*)$/.exec(path);
    if (!match) return error(404, `The fake has no ${path}`);
    const [, upload, pkg, rest] = match;
    if (!this.apps.some(a => a.packageName === pkg)) return error(404, 'Package not found.');
    if (rest!.startsWith('reviews')) return this.#reviews(req.method!, rest!, raw);

    if (rest === 'edits' && req.method === 'POST') {
      // Opening an edit cancels the one before.
      this.openEdits.clear();
      const id = `e${this.#next++}`;
      this.openEdits.set(id, structuredClone(this.state));
      return [200, { id }];
    }
    const [, id, action, tail] = /^edits\/([^/:]+)(:\w+)?(?:\/(.*))?$/.exec(rest!) ?? [];
    const edit = this.openEdits.get(id!);
    if (!edit) return error(400, 'This edit is no longer open.');
    if (action === ':validate') return [200, {}];
    if (action === ':commit') {
      this.commits.push(url.searchParams);
      this.state = edit;
      this.openEdits.delete(id!);
      this.writes.push('commit');
      return [200, { id }];
    }
    if (!tail) {
      this.openEdits.delete(id!);
      return [204];
    }

    const parts = tail.split('/');
    if (upload) {
      if ((parts[0] === 'bundles' || parts[0] === 'apks') && url.searchParams.get('uploadType') === 'resumable') {
        const session = `/upload-session/${this.#next++}`;
        this.#session.set(session, { id: id!, kind: parts[0] });
        return [200, undefined, { location: `${this.url}${session}` }];
      }
      if (parts[0] === 'listings' && url.searchParams.get('uploadType') === 'media') {
        const image = { id: `img${this.#next++}`, url: 'https://img.example/new', sha256: 'new', aiGeneratedState: url.searchParams.get('aiGeneratedState') ?? undefined };
        (edit.images[`${parts[1]}/${parts[2]}`] ??= []).push(image);
        return [200, { image }];
      }
      return error(400, 'Unknown upload');
    }
    if (parts[0] === 'details') return [200, { defaultLanguage: 'en-US' }];
    if (parts[0] === 'bundles') return [200, { bundles: edit.bundles }];
    // Google leaves an empty list out.
    if (parts[0] === 'apks') return [200, edit.apks.length ? { apks: edit.apks } : {}];
    if (parts[0] === 'tracks') {
      if (req.method === 'GET') return [200, { tracks: edit.tracks }];
      const body = JSON.parse(raw.toString());
      const track = edit.tracks.find(t => t.track === parts[1]);
      if (track) track.releases = body.releases;
      else edit.tracks.push(body);
      return [200, body];
    }
    if (parts[0] === 'listings') {
      const [, language, type, imageId] = parts;
      if (!language) return [200, { listings: Object.values(edit.listings) }];
      if (!type) {
        const body = JSON.parse(raw.toString());
        edit.listings[language] = req.method === 'PATCH' ? { ...edit.listings[language], ...body } : body;
        return [200, edit.listings[language]];
      }
      const key = `${language}/${type}`;
      if (req.method === 'GET') return [200, { images: edit.images[key] }];
      edit.images[key] = imageId ? edit.images[key]!.filter(i => i.id !== imageId) : [];
      return [204];
    }
    return error(404, `The fake has no ${req.method} ${path}`);
  }

  #reviews(method: string, rest: string, raw: Buffer): Answer {
    if (rest === 'reviews') return [200, { reviews: this.reviews }];
    const reply = rest.endsWith(':reply');
    const id = rest.slice('reviews/'.length, reply ? -':reply'.length : undefined);
    const review = this.reviews.find(r => r.reviewId === id);
    if (!review) return error(404, 'Review not found.');
    if (method === 'GET') return [200, review];
    const { replyText } = JSON.parse(raw.toString());
    review.comments = [...review.comments.filter(c => c.userComment), { developerComment: { text: replyText } }];
    this.writes.push(`reply ${id}`);
    return [200, { result: { replyText } }];
  }

  #token(form: URLSearchParams): Answer {
    const [head, claims, signature] = form.get('assertion')?.split('.') ?? [];
    const signed = verify('sha256', Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature ?? '', 'base64url'));
    const { iss, aud, scope, exp, iat } = JSON.parse(Buffer.from(claims!, 'base64url').toString());
    const scopes: Record<string, string> = { 'robot@example.iam.gserviceaccount.com': '/auth/androidpublisher', 'ads-robot@example.iam.gserviceaccount.com': '/auth/adwords' };
    if (!signed || !scopes[iss] || aud !== `${this.url}/token` || !scope.includes(scopes[iss]) || exp - iat > 3600) {
      return [400, { error: 'invalid_grant', error_description: 'Bad signature or claims' }];
    }
    const token = `token-${++this.tokens}`;
    this.issued.set(token, { email: iss, scope });
    return [200, { access_token: token, expires_in: this.tokenLifetime }];
  }
}

function error(status: number, message: string): Answer {
  return [status, { error: { code: status, message } }];
}
