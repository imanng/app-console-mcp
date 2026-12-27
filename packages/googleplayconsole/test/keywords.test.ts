import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { loadAdsConfig } from '../src/config.ts';
import { FakeGooglePlay, privateKey, type Answer } from './fake-api.ts';
import { connect, type Connection } from './harness.ts';

const EMAIL = 'ads-robot@example.iam.gserviceaccount.com';

/** A config folder with only the Google Ads settings: no Google Play key. */
function adsDir(googleAds: object | undefined = { customerId: '123-456-7890' }, keyFile = 'ads-service-account.json'): string {
  const dir = mkdtempSync(join(tmpdir(), 'gp-ads-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ googleAds }));
  const key = join(dir, keyFile);
  writeFileSync(key, JSON.stringify({ type: 'service_account', client_email: EMAIL, private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) }));
  chmodSync(key, 0o600);
  return dir;
}

const idea = (text: string, avg?: number, more: object = {}) => ({
  text,
  keywordIdeaMetrics: { ...(avg === undefined ? {} : { avgMonthlySearches: String(avg) }), competition: 'LOW', competitionIndex: '12' },
  ...more,
});

describe('the Google Ads settings', () => {
  const load = (dir: string) => {
    try {
      return loadAdsConfig(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('takes account numbers with or without dashes, and another key file', () => {
    const config = load(adsDir({ customerId: '123-456-7890', loginCustomerId: '9998887777', keyFile: 'other.json' }, 'other.json'));
    assert.deepEqual([config.customerId, config.loginCustomerId, config.email], ['1234567890', '9998887777', EMAIL]);
    assert.equal(config.adsUrl, 'https://googleads.googleapis.com');
  });

  test('says what is missing or wrong', () => {
    assert.throws(() => load(mkdtempSync(join(tmpdir(), 'gp-none-'))), /not set up yet.*Set up keyword ideas/);
    assert.throws(() => load(adsDir({ customerId: '12' })), /10-digit/);
    assert.throws(() => load(adsDir(undefined, 'elsewhere.json')), /ads-service-account\.json is missing.*Set up keyword ideas/);
    const open = adsDir();
    chmodSync(join(open, 'ads-service-account.json'), 0o644);
    assert.throws(() => load(open), /chmod 600/);
    const broken = adsDir();
    writeFileSync(join(broken, 'config.json'), '{');
    assert.throws(() => load(broken), /not valid JSON/);
  });
});

describe('keyword_ideas', () => {
  const api = new FakeGooglePlay();
  let person: Connection;
  let asked: { path: string; body: any; headers: IncomingMessage['headers']; at: number }[] = [];
  let pages: object[][] = [];
  /** Lets a test make Google Ads refuse a keyword request. */
  let refuse: (() => Answer | undefined) | undefined;
  const planning = () => asked.filter(a => a.path.endsWith(':generateKeywordIdeas'));
  const failure = (status: number, kind: string, code: string): Answer => [
    status,
    { error: { code: status, message: 'Request failed.', details: [{ '@type': 'GoogleAdsFailure', errors: [{ errorCode: { [kind]: code }, message: `Google's words for ${code}.` }] }] } },
  ];

  before(async () => {
    await api.start();
    api.ads = (req, path, raw) => {
      const token = api.issued.get(req.headers.authorization?.replace('Bearer ', '') ?? '');
      if (token?.email !== EMAIL || token.scope !== 'https://www.googleapis.com/auth/adwords') return [401, { error: { message: 'Bad token' } }];
      const body = JSON.parse(raw.toString());
      asked.push({ path, body, headers: req.headers, at: Date.now() });
      if (path === '/v26/customers/1234567890/googleAds:search') {
        if (body.query.includes('FROM geo_target_constant')) {
          return [200, body.query.includes("country_code = 'VN'") ? { results: [{ geoTargetConstant: { resourceName: 'geoTargetConstants/2704', name: 'Vietnam' } }] } : {}];
        }
        const languages = [['1040', 'Vietnamese', 'vi'], ['1017', 'Chinese (simplified)', 'zh_CN'], ['1018', 'Chinese (traditional)', 'zh_TW']];
        // One language a page, so that paging is exercised.
        const at = Number(body.pageToken ?? 0);
        const [id, name, code] = languages[at]!;
        return [200, { results: [{ languageConstant: { resourceName: `languageConstants/${id}`, name, code } }], ...(at < 2 ? { nextPageToken: String(at + 1) } : {}) }];
      }
      if (path !== '/v26/customers/1234567890:generateKeywordIdeas') return [404, {}];
      const refused = refuse?.();
      if (refused) return refused;
      const at = Number(body.pageToken ?? 0);
      return [200, { results: pages[at], ...(at + 1 < pages.length ? { nextPageToken: String(at + 1) } : {}) }];
    };
    person = await connect(api, { dir: adsDir() });
  });
  beforeEach(() => {
    asked = [];
    refuse = undefined;
    pages = [[idea('ticket stub', 90), idea('rare one'), idea('ticket', 5400, { closeVariants: ['tickets'] })]];
  });
  after(async () => {
    await person.close();
    api.stop();
  });

  test('sorts by monthly searches and says what the numbers are, without a Google Play key', async () => {
    const res = await person.call('keyword_ideas', { keywords: ['ticket'], country: 'vn', language: 'vi' });
    assert.equal(res.isError, false, res.text);
    assert.match(res.json.source, /not Google Play/);
    assert.deepEqual([res.json.country, res.json.language, res.json.found], ['Vietnam', 'Vietnamese', 3]);
    assert.deepEqual(res.json.ideas, [
      { keyword: 'ticket', googleSearchesPerMonth: 5400, advertiserCompetition: 'LOW', advertiserCompetitionIndex: 12, closeVariants: ['tickets'] },
      { keyword: 'ticket stub', googleSearchesPerMonth: 90, advertiserCompetition: 'LOW', advertiserCompetitionIndex: 12 },
      { keyword: 'rare one', advertiserCompetition: 'LOW', advertiserCompetitionIndex: 12 },
    ]);
    const [{ body, headers }] = planning() as [(typeof asked)[number]];
    assert.deepEqual(body, {
      keywordSeed: { keywords: ['ticket'] },
      geoTargetConstants: ['geoTargetConstants/2704'],
      language: 'languageConstants/1040',
      keywordPlanNetwork: 'GOOGLE_SEARCH',
      includeAdultKeywords: false,
    });
    assert.equal(headers['developer-token'], undefined);
    assert.equal(headers['login-customer-id'], undefined);
    assert.equal(person.forms.length, 0);
  });

  test('starts from a page, or from words and a page', async () => {
    const url = 'https://play.google.com/store/apps/details?id=com.example.stubby';
    await person.call('keyword_ideas', { url });
    await person.call('keyword_ideas', { url, keywords: ['stub'] });
    assert.deepEqual(planning().map(p => p.body.urlSeed ?? p.body.keywordAndUrlSeed), [{ url }, { url, keywords: ['stub'] }]);
    assert.equal(planning()[0]!.body.language, undefined);
  });

  test('reads every page before sorting, at most one request a second', async () => {
    pages = [[idea('small', 10)], [idea('big', 1000)]];
    const res = await person.call('keyword_ideas', { keywords: ['a'], limit: 1 });
    assert.deepEqual(res.json.ideas.map((i: any) => i.keyword), ['big']);
    assert.equal(res.json.found, 2);
    const [first, second] = planning();
    assert.ok(second!.at - first!.at >= 1000, `${second!.at - first!.at} ms apart`);
  });

  test('refuses input it cannot use', async () => {
    for (const [args, reason] of [
      [{}, /keywords, a url or both/],
      [{ keywords: ['a'], country: 'ZZ' }, /no country with the code ZZ/],
      [{ keywords: ['a'], language: 'xx' }, /can't target the language "xx"/],
      [{ keywords: ['a'], language: 'zh' }, /several languages.*zh_CN.*zh_TW/],
    ] as const) {
      const res = await person.call('keyword_ideas', args);
      assert.equal(res.isError, true);
      assert.match(res.text, reason);
    }
    assert.equal(planning().length, 0);
    assert.equal((await person.call('keyword_ideas', { keywords: ['a'], language: 'zh-TW' })).json.language, 'Chinese (traditional)');
  });

  test('explains what to fix when Google refuses', async () => {
    for (const [answer, reason] of [
      [failure(403, 'authorizationError', 'CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION'), /Google's words.*need Basic access/],
      [failure(403, 'authorizationError', 'ACTION_NOT_PERMITTED'), /need Basic access/],
      [failure(403, 'authorizationError', 'USER_PERMISSION_DENIED'), /Add ads-robot@example\S+ to Google Ads account 1234567890.*loginCustomerId/],
      [failure(401, 'authenticationError', 'NOT_ADS_USER'), /Add ads-robot@example/],
      [[403, { error: { message: 'Google Ads API has not been used in project 1.' } }], /has not been used.*is enabled/],
    ] as [Answer, RegExp][]) {
      refuse = () => answer;
      const res = await person.call('keyword_ideas', { keywords: ['a'] });
      assert.equal(res.isError, true);
      assert.match(res.text, reason);
    }
  });

  test('tries again when Google is busy, then says so', async () => {
    let calls = 0;
    refuse = () => (++calls === 1 ? failure(429, 'quotaError', 'RESOURCE_EXHAUSTED') : undefined);
    assert.equal((await person.call('keyword_ideas', { keywords: ['a'] })).isError, false);
    refuse = () => failure(429, 'quotaError', 'RESOURCE_EXHAUSTED');
    assert.match((await person.call('keyword_ideas', { keywords: ['a'] })).text, /one keyword request a second/);
  });

  test('names the manager account when there is one', async () => {
    const managed = await connect(api, { dir: adsDir({ customerId: '1234567890', loginCustomerId: '999-888-7777' }) });
    try {
      assert.equal((await managed.call('keyword_ideas', { keywords: ['a'] })).isError, false);
      assert.equal(planning()[0]!.headers['login-customer-id'], '9998887777');
    } finally {
      await managed.close();
    }
  });

  test('without its settings only this tool stops working', async () => {
    const plain = await connect(api);
    try {
      const res = await plain.call('keyword_ideas', { keywords: ['a'] });
      assert.equal(res.isError, true);
      assert.match(res.text, /not set up yet/);
      assert.equal((await plain.call('list_reviews', { app: 'com.example.stubby' })).isError, false);
    } finally {
      await plain.close();
    }
  });
});
