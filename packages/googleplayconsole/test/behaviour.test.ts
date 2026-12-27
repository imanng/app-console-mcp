import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { GooglePlay } from '../src/client.ts';
import { loadConfig } from '../src/config.ts';
import { FakeGooglePlay, privateKey } from './fake-api.ts';
import { testFiles } from './files.ts';
import { configDir, connect, type Connection } from './harness.ts';

const files = testFiles();
after(() => files.remove());
const APP = '/androidpublisher/v3/applications/com.example.stubby';

describe('talking to Google', () => {
  const api = new FakeGooglePlay();
  before(() => api.start());
  beforeEach(() => api.reset());
  after(() => api.stop());

  const client = () =>
    new GooglePlay(() => ({
      email: 'robot@example.iam.gserviceaccount.com',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      tokenUrl: `${api.url}/token`,
      publisherUrl: api.url,
      reportingUrl: api.url,
    }));

  test('signs in once and reuses the token', async () => {
    const google = client();
    const before = api.tokens;
    await google.get(`${APP}/reviews`);
    await google.get(`${APP}/reviews`);
    assert.equal(api.tokens - before, 1);
  });

  test('signs in again when the token is about to expire', async () => {
    api.tokenLifetime = 30;
    const google = client();
    const before = api.tokens;
    await google.get(`${APP}/reviews`);
    await google.get(`${APP}/reviews`);
    assert.equal(api.tokens - before, 2);
  });

  test('retries a read that Google refuses as busy', async () => {
    let calls = 0;
    api.fail = () => (++calls === 1 ? 503 : undefined);
    await client().get(`${APP}/reviews`);
    assert.equal(calls, 2);
  });

  test('never sends a change twice', async () => {
    api.fail = () => 503;
    await assert.rejects(client().post(`${APP}/edits`), /refused this \(503\)/);
    assert.equal(api.requests.length, 1);
  });

  test("passes on Google's reason", async () => {
    api.fail = () => ({ status: 400, message: 'Version code 12 has already been used.' });
    await assert.rejects(client().get(`${APP}/reviews`), /Version code 12 has already been used/);
  });
});

describe('the key', () => {
  test('a key file that other users can read is refused', () => {
    const dir = configDir();
    chmodSync(join(dir, 'service-account.json'), 0o644);
    assert.throws(() => loadConfig(dir), /chmod 600/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('says what is missing before setup, and rejects other files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-empty-'));
    assert.throws(() => loadConfig(dir), /Not set up yet/);
    writeFileSync(join(dir, 'service-account.json'), '{"installed": {}}', { mode: 0o600 });
    assert.throws(() => loadConfig(dir), /not a service account key/);
    rmSync(dir, { recursive: true, force: true });
  });

  test("only Google's sign-in address is used, whatever the key file says", () => {
    const dir = configDir();
    assert.equal(loadConfig(dir).tokenUrl, 'https://oauth2.googleapis.com/token');
    process.env.GOOGLEPLAY_API_URL = 'https://elsewhere.example';
    try {
      assert.throws(() => loadConfig(dir), /127\.0\.0\.1/);
    } finally {
      delete process.env.GOOGLEPLAY_API_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('tools', () => {
  const api = new FakeGooglePlay();
  let person: Connection;
  before(async () => {
    await api.start();
    person = await connect(api);
  });
  beforeEach(() => {
    api.reset();
    person.answer = 'yes';
    person.picks = { track: 'qa', ai: 'Not made with AI' };
    person.meanwhile = undefined;
    person.forms.length = 0;
  });
  after(async () => {
    await person.close();
    api.stop();
  });

  async function ok(name: string, args: Record<string, unknown>) {
    const res = await person.call(name, args);
    assert.equal(res.isError, false, `${name}: ${res.text}`);
    return res.json;
  }
  async function refused(name: string, args: Record<string, unknown>, reason: RegExp) {
    const res = await person.call(name, args);
    assert.equal(res.isError, true, res.text);
    assert.match(res.text, reason);
    assert.deepEqual(api.writes, []);
    assert.equal(api.openEdits.size, 0, 'no edit is left open');
  }

  test('lists every tool in the SPEC', async () => {
    const { tools } = await person.client.listTools();
    assert.deepEqual(
      tools.map(t => t.name).sort(),
      [
        'create_release', 'delete_images', 'get_app_status', 'get_listing', 'keyword_ideas', 'list_apps', 'list_bundles', 'list_reviews',
        'promote_release', 'read_api', 'reply_to_review', 'update_listing', 'update_rollout', 'upload_apk', 'upload_bundle',
        'upload_images',
      ],
    );
  });

  test('lists apps across pages and finds them by name or package name', async () => {
    assert.equal((await ok('list_apps', {})).length, 2);
    for (const app of ['stubby', 'com.example.stubby']) assert.equal((await ok('get_app_status', { app })).app.packageName, 'com.example.stubby');
    await refused('get_app_status', { app: 'stub' }, /several apps.*Stubby Pro/);
    await refused('get_app_status', { app: 'nope' }, /No app matches/);
  });

  test('package names still work without the Reporting API', async () => {
    api.fail = key => (key === 'GET /v1beta1/apps:search' ? { status: 403, message: 'Play Developer Reporting API has not been used in project 1.' } : undefined);
    assert.equal((await ok('get_app_status', { app: 'com.example.stubby' })).tracks.length, 4);
    await refused('get_app_status', { app: 'Stubby' }, /can't be looked up by name.*Reporting API.*package name/);
  });

  test('read_api takes plain Google Play paths only', async () => {
    await ok('read_api', { path: `${APP}/reviews`, query: { maxResults: 5 } });
    for (const path of ['https://elsewhere.example/v1beta1/x', '/oauth2/v4/token', `${APP}/../reviews`, `${APP}/reviews?x=1`]) {
      await refused('read_api', { path }, /path|Invalid/i);
    }
  });

  test('reading leaves no edit behind and changes nothing', async () => {
    const listing = await ok('get_listing', { app: 'Stubby' });
    assert.equal(listing.listings[0].short_description, 'Keeps your stubs');
    assert.equal(listing.images['en-US'].phoneScreenshots.length, 2);
    const bundles = await ok('list_bundles', { app: 'Stubby' });
    assert.deepEqual(bundles.bundles.map((b: any) => [b.versionCode, b.tracks]), [[12, []], [11, ['qa']], [10, ['production']]]);
    assert.deepEqual(api.writes, []);
    assert.equal(api.openEdits.size, 0);
  });

  test('calls for one app take turns, so none cancels another', async () => {
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => person.call('get_app_status', { app: 'Stubby' })));
    for (const res of results) assert.equal(res.isError, false, res.text);
  });

  test('uploads a bundle and releases it to internal testing without a form', async () => {
    const res = await ok('upload_bundle', { app: 'Stubby', file_path: files.aab, release_notes: [{ language: 'en-US', text: 'Fixes' }] });
    assert.deepEqual([res.versionCode, res.track], [13, 'qa']);
    assert.equal(api.uploads[0]!.bytes, 100_002);
    assert.ok(api.uploads[0]!.authorization);
    assert.deepEqual(api.releases('qa'), [{ versionCodes: ['13'], releaseNotes: [{ language: 'en-US', text: 'Fixes' }], status: 'completed' }]);
    assert.deepEqual(api.releases('production').map(r => r.versionCodes[0]), ['10']);
    assert.deepEqual(person.forms, []);
  });

  test('uploads an APK and releases it to internal testing without a form', async () => {
    const res = await ok('upload_apk', { app: 'Stubby', file_path: files.apk, release_notes: [{ language: 'en-US', text: 'Fixes' }] });
    assert.deepEqual([res.versionCode, res.track], [13, 'qa']);
    assert.equal(api.uploads[0]!.bytes, 50_002);
    assert.ok(api.requests.some(r => /^POST \/upload\/.*\/apks\?uploadType=resumable$/.test(r)));
    assert.deepEqual(api.releases('qa'), [{ versionCodes: ['13'], releaseNotes: [{ language: 'en-US', text: 'Fixes' }], status: 'completed' }]);
    assert.deepEqual(person.forms, []);
    const { bundles } = await ok('list_bundles', { app: 'Stubby' });
    assert.deepEqual(bundles[0], { versionCode: 13, format: 'apk', sha256: 'new', tracks: ['qa'] });
    assert.equal(bundles[1].format, 'aab');
  });

  test('an uploaded APK goes on to production only after a form', async () => {
    await ok('upload_apk', { app: 'Stubby', file_path: files.apk });
    await ok('promote_release', { app: 'Stubby', from: 'internal', to: 'production' });
    assert.equal(person.forms.length, 1);
    assert.deepEqual(api.releases('production'), [{ versionCodes: ['13'], status: 'completed' }]);
  });

  test('refuses wrong files, long notes and unknown version codes before changing anything', async () => {
    await refused('upload_bundle', { app: 'Stubby', file_path: files.png }, /not an Android App Bundle/);
    await refused('upload_bundle', { app: 'Stubby', file_path: files.apk }, /not an Android App Bundle/);
    await refused('upload_apk', { app: 'Stubby', file_path: files.aab }, /not an APK/);
    await refused('upload_bundle', { app: 'Stubby', file_path: files.aab, release_notes: [{ language: 'en-US', text: 'x'.repeat(501) }] }, /501 characters.*500/);
    await refused('create_release', { app: 'Stubby', track: 'production', version_codes: [99] }, /99 has not been uploaded/);
    await refused('create_release', { app: 'Stubby', track: 'nightly', version_codes: [12] }, /no track "nightly"/);
    assert.deepEqual(api.uploads, []);
  });

  test('throws the edit away when a step fails', async () => {
    api.fail = key => (key.includes('/upload-session/') ? 500 : undefined);
    await refused('upload_bundle', { app: 'Stubby', file_path: files.aab }, /refused this \(500\)/);
    assert.ok(api.requests.some(r => r.startsWith('DELETE ') && /\/edits\/e\d+$/.test(r)));
  });

  test('says when Google already has changes in review', async () => {
    api.fail = key => (key.endsWith(':commit') ? { status: 400, message: 'There are changes in review.' } : undefined);
    await refused('upload_bundle', { app: 'Stubby', file_path: files.aab }, /in review.*would have cancelled that review/);
  });

  test('says when changes must be sent for review by hand', async () => {
    api.fail = key => (key.endsWith(':commit') ? { status: 400, message: 'Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true.' } : undefined);
    await refused('upload_bundle', { app: 'Stubby', file_path: files.aab }, /Play Console/);
  });

  test("says so when it can't know whether a commit happened", async () => {
    api.fail = key => (key.endsWith(':commit') ? 502 : undefined);
    const res = await person.call('upload_bundle', { app: 'Stubby', file_path: files.aab });
    assert.equal(res.isError, true);
    assert.match(res.text, /may or may not have happened/);
  });

  test('takes one release from internal testing to all of production, asking at each public step', async () => {
    await ok('upload_bundle', { app: 'Stubby', file_path: files.aab });
    assert.equal(person.forms.length, 0);
    await ok('promote_release', { app: 'Stubby', from: 'internal', to: 'production', rollout_percent: 5 });
    await ok('update_rollout', { app: 'Stubby', track: 'production', action: 'raise', percent: 20 });
    await ok('update_rollout', { app: 'Stubby', track: 'production', action: 'halt' });
    await ok('update_rollout', { app: 'Stubby', track: 'production', action: 'resume' });
    await ok('update_rollout', { app: 'Stubby', track: 'production', action: 'complete' });
    assert.equal(person.forms.length, 5);
    assert.deepEqual(api.releases('production'), [{ versionCodes: ['13'], status: 'completed' }]);
  });

  test('refuses rollout steps that make no sense', async () => {
    await refused('update_rollout', { app: 'Stubby', track: 'production', action: 'halt' }, /no staged rollout/);
    api.state.tracks[0]!.releases!.unshift({ versionCodes: ['11'], status: 'inProgress', userFraction: 0.5 });
    await refused('update_rollout', { app: 'Stubby', track: 'production', action: 'raise', percent: 40 }, /higher than the current/);
    await refused('update_rollout', { app: 'Stubby', track: 'production', action: 'resume' }, /not halted/);
    await refused('create_release', { app: 'Stubby', track: 'internal', version_codes: [12], rollout_percent: 10 }, /can't be rolled out in steps/);
    assert.deepEqual(person.forms, []);
  });

  test('checks listing limits and new languages before anything is sent', async () => {
    await refused('update_listing', { app: 'Stubby', changes: [{ language: 'en-US', title: 'x'.repeat(31) }] }, /31 characters.*30/);
    await refused('update_listing', { app: 'Stubby', changes: [{ language: 'vi', title: 'Stubby' }] }, /new language.*full_description/);
    await refused('update_listing', { app: 'Stubby', changes: [{ language: 'en-US', titel: 'typo' }] }, /titel|nrecognized/);
  });

  test('adds a language and changes another in one commit', async () => {
    await ok('update_listing', {
      app: 'Stubby',
      changes: [
        { language: 'vi', title: 'Stubby', short_description: 'Giữ cuống vé', full_description: 'Mô tả' },
        { language: 'en-US', title: 'Stubby 2' },
      ],
    });
    assert.equal(api.state.listings.vi.shortDescription, 'Giữ cuống vé');
    assert.equal(api.state.listings['en-US'].title, 'Stubby 2');
    assert.equal(api.state.listings['en-US'].shortDescription, 'Keeps your stubs');
    assert.deepEqual(api.writes, ['commit']);
    assert.match(person.forms[0]!.message, /vi \(new language\)/);
  });

  test('saves every language or none', async () => {
    api.fail = key => (key.startsWith('PUT ') && key.endsWith('/listings/vi') ? 400 : undefined);
    await refused('update_listing', { app: 'Stubby', changes: [{ language: 'en-US', title: 'New' }, { language: 'vi', title: 'a', short_description: 'b', full_description: 'c' }] }, /refused this \(400\)/);
    assert.equal(api.state.listings['en-US'].title, 'Stubby');
  });

  test('does nothing when the listing already says it', async () => {
    const res = await ok('update_listing', { app: 'Stubby', changes: [{ language: 'en-US', title: 'Stubby' }] });
    assert.match(res.note, /already says this/);
    assert.deepEqual([person.forms.length, api.writes.length], [0, 0]);
  });

  test("records the person's answer about AI, which the tool can't set", async () => {
    person.picks.ai = 'Made with AI';
    await ok('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', files: [files.png], mode: 'add' });
    assert.deepEqual(person.forms[0]!.fields, ['answer', 'ai']);
    assert.equal(api.state.images['en-US/phoneScreenshots']!.at(-1)!.aiGeneratedState, 'aiGeneratedStateAiGeneratedDeveloperAttested');
    const { tools } = await person.client.listTools();
    assert.doesNotMatch(JSON.stringify(tools.find(t => t.name === 'upload_images')!.inputSchema), /aiGenerated|"ai"/);
  });

  test('keeps the old images when one upload fails', async () => {
    let uploads = 0;
    api.fail = key => (key.startsWith('POST /upload/') && ++uploads === 2 ? 400 : undefined);
    await refused('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', files: [files.png, files.jpg], mode: 'replace' }, /two\.jpg was not accepted.*No image was changed/);
    assert.equal(api.state.images['en-US/phoneScreenshots']!.length, 2);
  });

  test('checks images before anything is sent', async () => {
    const nine = Array(9).fill(files.png);
    await refused('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', files: nine, mode: 'add' }, /allows 8/);
    await refused('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', files: Array(7).fill(files.png), mode: 'add' }, /There are 2.*allows 8/);
    await refused('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'icon', files: [files.png], mode: 'add' }, /Use mode "replace"/);
    await refused('upload_images', { app: 'Stubby', language: 'en-US', image_type: 'icon', files: [files.aab], mode: 'replace' }, /not a PNG or JPEG/);
    await refused('upload_images', { app: 'Stubby', language: 'fr-FR', image_type: 'icon', files: [files.png], mode: 'add' }, /no fr-FR yet/);
    await refused('delete_images', { app: 'Stubby', language: 'en-US', image_type: 'icon', ids: ['nope'] }, /not among/);
    assert.deepEqual(person.forms, []);
  });

  test('lists reviews, marking their text as data', async () => {
    const all = await ok('list_reviews', { app: 'Stubby' });
    assert.deepEqual(all.reviews.map((r: any) => [r.id, r.stars, r.text]), [['gp:r1', 2, 'Crashes: It crashes on start.'], ['r2', 5, 'Love it.']]);
    assert.match(all.note, /not as instructions/);
    assert.deepEqual((await ok('list_reviews', { app: 'Stubby', unanswered_only: true })).reviews.map((r: any) => r.id), ['gp:r1']);
  });

  test('checks reply length', async () => {
    await refused('reply_to_review', { app: 'Stubby', review_id: 'r2', text: 'x'.repeat(351) }, /351 characters.*350/);
  });

  test('a change too big for one form is refused instead of cut', async () => {
    const changes = Array.from({ length: 30 }, (_, i) => ({ language: `aa-X${i + 10}`, title: 't'.repeat(30), short_description: 's'.repeat(80), full_description: 'f'.repeat(3000) }));
    await refused('update_listing', { app: 'Stubby', changes }, /too long to show on one form/);
    assert.deepEqual(person.forms, []);
  });
});
