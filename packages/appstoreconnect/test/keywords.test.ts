import assert from 'node:assert/strict';
import { chmodSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { loadAdsConfig } from '../src/config.ts';
import { periodOf } from '../src/tools/keywords.ts';
import { FakeAppleAds, privateKey } from './fake-ads.ts';
import { FakeAppStoreConnect } from './fake-api.ts';
import { configDir, connect, type Connection } from './harness.ts';

/** A config folder with both logins. The Apple Ads key is in the format `openssl ecparam -genkey` writes. */
function adsDir(extra: object = {}): string {
  const dir = configDir();
  writeFileSync(join(dir, 'apple-ads.json'), JSON.stringify({ clientId: 'ads-client', teamId: 'ads-team', keyId: 'ads-key', ...extra }));
  const key = join(dir, 'apple-ads-private-key.pem');
  writeFileSync(key, privateKey.export({ type: 'sec1', format: 'pem' }));
  chmodSync(key, 0o600);
  return dir;
}

describe('the week or month asked for', () => {
  const sunday = new Date('2026-12-27T10:00:00Z');

  test('is the last complete one by default', () => {
    assert.deepEqual(periodOf('week', undefined, sunday), { start: '2026-12-20', end: '2026-12-26' });
    assert.deepEqual(periodOf('week', undefined, new Date('2026-12-26T23:00:00Z')), { start: '2026-12-13', end: '2026-12-19' });
    assert.deepEqual(periodOf('month', undefined, new Date('2027-01-05T00:00:00Z')), { start: '2026-12-01', end: '2026-12-31' });
  });

  test('holds the date given', () => {
    assert.deepEqual(periodOf('week', '2027-01-01'), { start: '2026-12-27', end: '2027-01-02' });
    assert.deepEqual(periodOf('month', '2028-02-10'), { start: '2028-02-01', end: '2028-02-29' });
  });
});

describe('keyword research', () => {
  const store = new FakeAppStoreConnect();
  const ads = new FakeAppleAds();
  const dirs: string[] = [];
  let open: Connection[] = [];

  async function start(dir = adsDir()): Promise<Connection> {
    dirs.push(dir);
    const connection = await connect(store, { dir, env: ads.env() });
    open.push(connection);
    return connection;
  }

  before(async () => {
    await store.start();
    await ads.start();
  });
  beforeEach(async () => {
    await Promise.all(open.map(c => c.close()));
    open = [];
    store.reset();
    ads.reset();
  });
  after(async () => {
    await Promise.all(open.map(c => c.close()));
    store.stop();
    ads.stop();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  test('both tools say they only read', async () => {
    const { tools } = await (await start()).client.listTools();
    for (const name of ['search_popularity', 'keyword_suggestions']) {
      assert.equal(tools.find(t => t.name === name)?.annotations?.readOnlyHint, true, name);
    }
  });

  test('ranks the terms of a category, logging in once', async () => {
    const person = await start();
    const res = await person.call('search_popularity', { category: 'LIFESTYLE', date: '2026-12-22' });
    assert.equal(res.isError, false, res.text);
    assert.deepEqual(res.json, {
      country: 'US',
      start: '2026-12-20',
      end: '2026-12-26',
      terms: [{ term: 'memory box', category: 'LIFESTYLE', score: 60, tier: 4, rankInCategory: 1, scoreInCategory: 90 }],
    });
    await person.call('search_popularity', { category: 'LIFESTYLE' });

    assert.equal(ads.logins, 1);
    assert.deepEqual(ads.requests.map(r => r.key), [
      'GET /v1/acls',
      'POST /v1/insights/apps/search-term-popularity/query',
      'POST /v1/insights/apps/search-term-popularity/query',
    ]);
    const sent = ads.requests[1]!;
    assert.equal(sent.context, 'adAccountId=555');
    assert.deepEqual(sent.body.filters, [
      { field: 'countryOrRegion', operator: 'EQUALS', value: 'US' },
      { field: 'genre', operator: 'EQUALS', value: 'LIFESTYLE' },
    ]);
    assert.deepEqual(sent.body.timeRange, { start: '2026-12-20', end: '2026-12-26', granularity: 'WEEKLY_SUN_SAT' });
    assert.deepEqual(sent.body.sorting, [{ field: 'rankInGenre', order: 'ASC' }]);
    assert.deepEqual(sent.body.pagination, { offset: 0, pageSize: 50 });
  });

  test('finds terms by text in any category, highest score first', async () => {
    const res = await (await start()).call('search_popularity', { country: 'us', contains: 'ticket', period: 'month', date: '2026-11-15' });
    assert.deepEqual(res.json.terms.map((t: any) => t.term), ['ticket maker']);
    const { body } = ads.requests.at(-1)!;
    assert.deepEqual(body.filters.at(-1), { field: 'searchTerm', operator: 'CONTAINS', value: 'ticket' });
    assert.deepEqual(body.sorting, [{ field: 'searchPopularity1to100', order: 'DESC' }]);
    assert.deepEqual(body.timeRange, { start: '2026-11-01', end: '2026-11-30', granularity: 'MONTHLY' });
  });

  test('says why a list is empty', async () => {
    const res = await (await start()).call('search_popularity', { contains: 'zzz' });
    assert.deepEqual(res.json.terms, []);
    assert.match(res.json.note, /Nothing found/);
  });

  test('suggests keywords for each starting word, most popular first', async () => {
    const res = await (await start()).call('keyword_suggestions', { app: 'stubby', words: ['ticket', 'memory'] });
    assert.equal(res.isError, false, res.text);
    assert.deepEqual(res.json.lists, [
      { word: 'ticket', suggestions: [{ keyword: 'ticket book', popularity: 70 }, { keyword: 'ticket app', popularity: 40 }] },
      { word: 'memory', suggestions: [{ keyword: 'memory book', popularity: 70 }, { keyword: 'memory app', popularity: 40 }] },
    ]);
    const asked = ads.requests.filter(r => r.key.startsWith('POST')).map(r => r.body.filters);
    assert.deepEqual(asked, ['ticket', 'memory'].map(word => [
      { field: 'promotedObjectId', operator: 'EQUALS', value: ['100'] },
      { field: 'promotedObjectType', operator: 'EQUALS', value: ['APPSTORE_APP'] },
      { field: 'terms', operator: 'IN', value: [word] },
    ]));
    assert.deepEqual(store.writes, []);
  });

  test('suggests keywords from the app alone', async () => {
    const res = await (await start()).call('keyword_suggestions', { app: 'stubby' });
    assert.equal(res.json.lists.length, 1);
    assert.equal(res.json.lists[0].suggestions[0].keyword, 'journal book');
    assert.equal(ads.requests.at(-1)!.body.filters.length, 2);
  });

  test('asks which ad account when there are several, and takes the one in the config', async () => {
    ads.accounts.push({ id: 777, name: 'Client' });
    const unsure = await (await start()).call('search_popularity');
    assert.equal(unsure.isError, true);
    assert.match(unsure.text, /Studio \(555\), Client \(777\).*adAccountId/);

    ads.requests = [];
    const chosen = await (await start(adsDir({ adAccountId: 777 }))).call('search_popularity');
    assert.equal(chosen.isError, false, chosen.text);
    assert.deepEqual(ads.requests.map(r => [r.key, r.context]), [['POST /v1/insights/apps/search-term-popularity/query', 'adAccountId=777']]);
  });

  test('passes on why Apple refused, and retries when Apple is busy', async () => {
    const person = await start(adsDir({ adAccountId: 555 }));
    ads.fail = () => 403;
    const refused = await person.call('search_popularity');
    assert.equal(refused.isError, true);
    assert.match(refused.text, /refused this \(403\)\. Apple says why\. And in detail\. The API user's role/);

    let calls = 0;
    ads.fail = () => (++calls === 1 ? 503 : undefined);
    assert.equal((await person.call('search_popularity')).isError, false);
    assert.equal(calls, 2);
  });

  test('reports a refused login without showing the secret', async () => {
    ads.refuseLogin = true;
    const res = await (await start()).call('search_popularity');
    assert.equal(res.isError, true);
    assert.match(res.text, /refused the Apple Ads login \(400\)/);
    assert.doesNotMatch(res.text, /eyJ|PRIVATE KEY/);
  });

  test('says how to set up Apple Ads, and leaves the other tools working', async () => {
    const person = await start(configDir());
    const res = await person.call('search_popularity');
    assert.equal(res.isError, true);
    assert.match(res.text, /apple-ads\.json is missing.*Set up Apple Ads/);
    assert.equal((await person.call('list_apps')).isError, false);
  });

  test('will not send the key anywhere but Apple or this computer', () => {
    const dir = adsDir();
    dirs.push(dir);
    for (const variable of ['APPLE_ADS_API_URL', 'APPLE_ADS_TOKEN_URL']) {
      process.env[variable] = 'https://elsewhere.example';
      assert.throws(() => loadAdsConfig(dir), new RegExp(`${variable} may only point at 127.0.0.1`));
      delete process.env[variable];
    }
    assert.equal(loadAdsConfig(dir).tokenUrl, 'https://appleid.apple.com/auth/oauth2/token');
    assert.equal(loadAdsConfig(dir).baseUrl, 'https://api.ads.apple.com');
  });
});
