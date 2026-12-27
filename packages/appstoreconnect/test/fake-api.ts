/** A small in-memory stand-in for App Store Connect, enough for the paths the server uses. */
import { generateKeyPairSync, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });

interface Res {
  type: string;
  id: string;
  attributes: Record<string, any>;
  relationships?: Record<string, { data: any }>;
}

const one = (type: string, id: string) => ({ data: { type, id } });
const many = (type: string, ...ids: string[]) => ({ data: ids.map(id => ({ type, id })) });

function initialState(): Res[] {
  const res = (type: string, id: string, attributes: Record<string, any>, relationships?: Res['relationships']): Res => ({ type, id, attributes, relationships });
  return [
    res('apps', '100', { name: 'Stubby', bundleId: 'com.example.stubby', primaryLocale: 'en-US' }),
    res('apps', '200', { name: 'Stubby Pro', bundleId: 'com.example.stubbypro', primaryLocale: 'en-US' }),

    res('appStoreVersions', 'v-live', { versionString: '1.0', platform: 'IOS', appVersionState: 'READY_FOR_DISTRIBUTION', releaseType: 'MANUAL' }, { app: one('apps', '100') }),
    res('appStoreVersions', 'v-draft', { versionString: '1.1', platform: 'IOS', appVersionState: 'PREPARE_FOR_SUBMISSION', releaseType: 'MANUAL' }, { app: one('apps', '100'), build: one('builds', 'b7') }),

    res('appStoreVersionLocalizations', 'vl-live', { locale: 'en-US', description: 'Old description', promotionalText: 'Old promo' }, { appStoreVersion: one('appStoreVersions', 'v-live') }),
    res('appStoreVersionLocalizations', 'vl-draft', { locale: 'en-US', description: 'Old description', promotionalText: 'Old promo', whatsNew: '' }, { appStoreVersion: one('appStoreVersions', 'v-draft') }),
    res('appInfos', 'i-live', { state: 'READY_FOR_DISTRIBUTION' }, { app: one('apps', '100') }),
    res('appInfos', 'i-draft', { state: 'PREPARE_FOR_SUBMISSION' }, { app: one('apps', '100') }),
    res('appInfoLocalizations', 'il-live', { locale: 'en-US', name: 'Stubby', subtitle: 'Old subtitle' }, { appInfo: one('appInfos', 'i-live') }),
    res('appInfoLocalizations', 'il-draft', { locale: 'en-US', name: 'Stubby', subtitle: 'Old subtitle' }, { appInfo: one('appInfos', 'i-draft') }),

    res('appScreenshotSets', 'set1', { screenshotDisplayType: 'APP_IPHONE_67' }, { appStoreVersionLocalization: one('appStoreVersionLocalizations', 'vl-draft') }),
    res('appScreenshots', 's1', { fileName: 'home.png', assetDeliveryState: { state: 'COMPLETE' } }, { appScreenshotSet: one('appScreenshotSets', 'set1') }),
    res('appScreenshots', 's2', { fileName: 'detail.png', assetDeliveryState: { state: 'COMPLETE' } }, { appScreenshotSet: one('appScreenshotSets', 'set1') }),

    res('preReleaseVersions', 'pr', { version: '1.1', platform: 'IOS' }),
    res('builds', 'b7', { version: '7', processingState: 'VALID', uploadedDate: '2026-12-01T00:00:00Z', usesNonExemptEncryption: false, expired: false }, { app: one('apps', '100'), preReleaseVersion: one('preReleaseVersions', 'pr') }),

    res('betaGroups', 'g-int', { name: 'Team', isInternalGroup: true, hasAccessToAllBuilds: false }, { app: one('apps', '100'), builds: many('builds') }),
    res('betaGroups', 'g-auto', { name: 'Core', isInternalGroup: true, hasAccessToAllBuilds: true }, { app: one('apps', '100'), builds: many('builds') }),
    res('betaGroups', 'g-ext', { name: 'Friends', isInternalGroup: false }, { app: one('apps', '100'), builds: many('builds') }),

    res('customerReviews', 'r1', { rating: 2, title: 'Crashes', body: 'It crashes on start.', reviewerNickname: 'sam', createdDate: '2026-12-20T00:00:00Z', territory: 'USA' }, { app: one('apps', '100') }),
    res('customerReviews', 'r2', { rating: 5, title: 'Great', body: 'Love it.', reviewerNickname: 'kim', createdDate: '2026-12-19T00:00:00Z', territory: 'VNM' }, { app: one('apps', '100'), response: one('customerReviewResponses', 'reply2') }),
    res('customerReviewResponses', 'reply2', { responseBody: 'Thank you!', state: 'PUBLISHED' }, { review: one('customerReviews', 'r2') }),
  ];
}

export class FakeAppStoreConnect {
  url = '';
  resources: Res[] = initialState();
  /** Every request that would change something, as "METHOD /path". */
  writes: string[] = [];
  bodies: { key: string; body: any }[] = [];
  uploads: { path: string; bytes: number; authorization?: string }[] = [];
  /** Lets a test make a request fail: return a status for "METHOD /path". */
  fail: (key: string) => number | undefined = () => undefined;
  #server: Server | undefined;
  #next = 1;

  reset(): void {
    this.#next = 1;
    this.resources = initialState();
    this.writes = [];
    this.bodies = [];
    this.uploads = [];
    this.fail = () => undefined;
  }

  async start(): Promise<this> {
    this.#server = createServer((req, res) => void this.#handle(req).then(
      ([status, body]) => {
        res.writeHead(status, { 'content-type': 'application/json' });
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

  find(type: string, id: string): Res | undefined {
    return this.resources.find(r => r.type === type && r.id === id);
  }

  all(type: string): Res[] {
    return this.resources.filter(r => r.type === type);
  }

  add(type: string, attributes: Record<string, any>, relationships?: Res['relationships'], id = `new${this.#next++}`): Res {
    const resource = { type, id, attributes, relationships };
    this.resources.push(resource);
    return resource;
  }

  async #handle(req: IncomingMessage): Promise<[number, unknown?]> {
    const url = new URL(req.url!, this.url);
    const path = url.pathname;
    const key = `${req.method} ${path}`;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);

    if (path.startsWith('/upload/')) {
      this.writes.push(key);
      this.uploads.push({ path, bytes: raw.length, authorization: req.headers.authorization });
      return [this.fail(key) ?? 200, undefined];
    }
    if (!validToken(req.headers.authorization)) return [401, { errors: [{ detail: 'Bad token' }] }];
    const body = raw.length ? JSON.parse(raw.toString()) : undefined;
    if (req.method !== 'GET') {
      this.writes.push(key);
      this.bodies.push({ key, body });
    }
    const failure = this.fail(key);
    if (failure) return [failure, { errors: [{ detail: `Refused ${key}` }] }];
    if (req.method === 'GET') return this.#get(path, url.searchParams);
    return this.#write(req.method!, path, body);
  }

  #get(path: string, query: URLSearchParams): [number, unknown?] {
    const parts = path.split('/').slice(2); // drop "" and "v1"
    const [first, id, third] = parts;
    const where = (type: string, rel: string, target: string) => this.all(type).filter(r => r.relationships?.[rel]?.data?.id === target);
    const list = (data: Res[], included: Res[] = []) => [200, { data, included, links: {} }] as [number, unknown];
    const related = (data: Res[], ...names: string[]) =>
      data.flatMap(r => names.flatMap(n => [r.relationships?.[n]?.data ?? []].flat().map((ref: any) => this.find(ref.type, ref.id)!).filter(Boolean)));
    const filter = (name: string) => query.get(`filter[${name}]`);

    if (first === 'apps' && !id) return list(this.all('apps'));
    if (first === 'apps' && third === 'appStoreVersions') {
      const data = where('appStoreVersions', 'app', id!).filter(v => !filter('platform') || v.attributes.platform === filter('platform'));
      return list(data, related(data, 'build', 'appStoreVersionPhasedRelease'));
    }
    if (first === 'apps' && third === 'appInfos') return list(where('appInfos', 'app', id!));
    if (first === 'apps' && third === 'betaGroups') return list(where('betaGroups', 'app', id!));
    if (first === 'apps' && third === 'buildUploads') return list(where('buildUploads', 'app', id!));
    if (first === 'apps' && third === 'customerReviews') {
      let data = where('customerReviews', 'app', id!);
      if (filter('rating')) data = data.filter(r => filter('rating')!.split(',').includes(String(r.attributes.rating)));
      if (filter('territory')) data = data.filter(r => r.attributes.territory === filter('territory'));
      if (query.get('exists[publishedResponse]') === 'false') data = data.filter(r => !r.relationships?.response);
      return list(data, related(data, 'response'));
    }
    if (first === 'appInfos' && third === 'appInfoLocalizations') {
      return list(where('appInfoLocalizations', 'appInfo', id!).filter(l => !filter('locale') || l.attributes.locale === filter('locale')));
    }
    if (first === 'appStoreVersions' && third === 'appStoreVersionLocalizations') return list(where('appStoreVersionLocalizations', 'appStoreVersion', id!));
    if (first === 'appStoreVersionLocalizations' && third === 'appScreenshotSets') {
      const type = filter('screenshotDisplayType');
      return list(where('appScreenshotSets', 'appStoreVersionLocalization', id!).filter(s => !type || s.attributes.screenshotDisplayType === type));
    }
    if (first === 'appScreenshotSets' && third === 'appScreenshots') return list(where('appScreenshots', 'appScreenshotSet', id!));
    if (first === 'builds' && !id) {
      const version = (b: Res) => this.find('preReleaseVersions', b.relationships?.preReleaseVersion?.data.id)?.attributes;
      const data = this.all('builds').filter(
        b =>
          (!filter('app') || b.relationships?.app?.data.id === filter('app')) &&
          (!filter('version') || b.attributes.version === filter('version')) &&
          (!filter('preReleaseVersion.version') || version(b)?.version === filter('preReleaseVersion.version')) &&
          (!filter('preReleaseVersion.platform') || version(b)?.platform === filter('preReleaseVersion.platform')),
      );
      return list(data, related(data, 'preReleaseVersion', 'betaGroups'));
    }
    if (first === 'builds' && third === 'betaBuildLocalizations') return list(where('betaBuildLocalizations', 'build', id!));
    if (first === 'betaGroups' && !id) {
      return list(this.all('betaGroups').filter(g => g.relationships!.builds!.data.some((b: any) => b.id === filter('builds'))));
    }
    if (first === 'betaAppReviewSubmissions') return list(where('betaAppReviewSubmissions', 'build', filter('build')!));
    if (first === 'reviewSubmissions' && !id) {
      const states = filter('state')?.split(',');
      return list(where('reviewSubmissions', 'app', filter('app')!).filter(s => !states || states.includes(s.attributes.state)));
    }
    if (first === 'reviewSubmissions' && third === 'items') return list(where('reviewSubmissionItems', 'reviewSubmission', id!));
    if (parts.length === 2) {
      const found = this.find(first!, id!);
      return found ? [200, { data: found, included: related([found], 'response') }] : [404, { errors: [{ detail: 'Not found' }] }];
    }
    return [404, { errors: [{ detail: `The fake API has no GET ${path}` }] }];
  }

  #write(method: string, path: string, body: any): [number, unknown?] {
    const [, , type, id, , relationship] = path.split('/');
    if (method === 'DELETE') {
      this.resources = this.resources.filter(r => !(r.type === type && r.id === id));
      return [204];
    }
    if (relationship) {
      this.find(type!, id!)!.relationships![relationship]!.data.push(...body.data);
      return [204];
    }
    if (method === 'PATCH') {
      const found = this.find(type!, id!);
      if (!found) return [404, { errors: [{ detail: 'Not found' }] }];
      Object.assign(found.attributes, JSON.parse(JSON.stringify(body.data.attributes ?? {})));
      Object.assign((found.relationships ??= {}), body.data.relationships ?? {});
      if (type === 'reviewSubmissions') found.attributes.state = body.data.attributes.canceled ? 'CANCELING' : 'WAITING_FOR_REVIEW';
      return [200, { data: found }];
    }
    const created = this.add(body.data.type, { ...body.data.attributes }, body.data.relationships);
    if (created.type === 'appStoreVersions') created.attributes.appVersionState = 'PREPARE_FOR_SUBMISSION';
    if (created.type === 'reviewSubmissions') created.attributes.state = 'READY_FOR_REVIEW';
    if (created.type === 'appStoreVersionPhasedReleases') {
      this.find('appStoreVersions', body.data.relationships.appStoreVersion.data.id)!.relationships!.appStoreVersionPhasedRelease = one(created.type, created.id);
    }
    if (created.type === 'buildUploadFiles') {
      const size: number = body.data.attributes.fileSize;
      const half = Math.ceil(size / 2);
      created.attributes.uploadOperations = [
        { method: 'PUT', url: `${this.url}/upload/${created.id}/1`, offset: 0, length: half },
        { method: 'PUT', url: `${this.url}/upload/${created.id}/2`, offset: half, length: size - half },
      ];
    }
    if (created.type === 'appScreenshots') {
      created.attributes.uploadOperations = [{ method: 'PUT', url: `${this.url}/upload/${created.id}`, offset: 0, length: body.data.attributes.fileSize }];
      created.attributes.assetDeliveryState = { state: 'COMPLETE' };
    }
    return [201, { data: created }];
  }
}

function validToken(header: string | undefined): boolean {
  const [head, claims, signature] = header?.replace('Bearer ', '').split('.') ?? [];
  if (!head || !claims || !signature) return false;
  const { iss, aud, exp, iat } = JSON.parse(Buffer.from(claims, 'base64url').toString());
  const { kid, alg } = JSON.parse(Buffer.from(head, 'base64url').toString());
  const signed = verify('sha256', Buffer.from(`${head}.${claims}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
  return signed && alg === 'ES256' && kid === 'KEY123' && iss === 'issuer-1' && aud === 'appstoreconnect-v1' && exp - iat <= 1200 && exp * 1000 > Date.now();
}
