import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { AppStoreConnect } from '../src/client.ts';
import { loadConfig } from '../src/config.ts';
import { parsePlist, readIpa } from '../src/ipa.ts';
import { FakeAppStoreConnect, privateKey } from './fake-api.ts';
import { configDir, connect, type Connection } from './harness.ts';

const work = mkdtempSync(join(tmpdir(), 'asc-files-'));
after(() => rmSync(work, { recursive: true, force: true }));

/** A zip with one file in it, which is all an .ipa needs for these tests. */
function zip(name: string, content: Buffer): Buffer {
  const packed = deflateRawSync(content);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt16LE(name.length, 26);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(8, 10);
  entry.writeUInt32LE(packed.length, 20);
  entry.writeUInt16LE(name.length, 28);
  const body = Buffer.concat([local, Buffer.from(name), packed]);
  const directory = Buffer.concat([entry, Buffer.from(name)]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, directory, end]);
}

const plist = (bundleId: string) =>
  Buffer.from(`<plist><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleShortVersionString</key><string>1.2</string>
<key>CFBundleVersion</key><string>8</string>
</dict></plist>`);

function ipa(bundleId = 'com.example.stubby'): string {
  const path = join(work, `${bundleId}.ipa`);
  writeFileSync(path, zip('Payload/Stubby.app/Info.plist', plist(bundleId)));
  return path;
}

describe('talking to Apple', () => {
  const api = new FakeAppStoreConnect();
  let client: AppStoreConnect;
  before(async () => {
    await api.start();
    client = new AppStoreConnect(() => ({
      keyId: 'KEY123',
      issuerId: 'issuer-1',
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
      baseUrl: api.url,
    }));
  });
  beforeEach(() => api.reset());
  after(() => api.stop());

  test('signs requests with a token the key verifies', async () => {
    assert.equal((await client.list('/v1/apps')).data.length, 2);
  });

  test('retries a read that Apple refuses as busy', async () => {
    let calls = 0;
    api.fail = () => (++calls === 1 ? 503 : undefined);
    assert.equal((await client.get('/v1/apps')).data !== undefined, true);
    assert.equal(calls, 2);
  });

  test('never sends a change twice', async () => {
    api.fail = () => 503;
    await assert.rejects(client.post('/v1/appStoreVersions', {}), /refused this \(503\)/);
    assert.equal(api.writes.length, 1);
  });

  test("passes on Apple's reasons, including the ones hidden in associated errors", async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ errors: [{ detail: 'Cannot submit.', meta: { associatedErrors: { '/v1/x': [{ detail: 'Screenshots are missing.' }] } } }] }), { status: 409 });
    try {
      await assert.rejects(client.get('/v1/apps'), /Cannot submit\. Screenshots are missing\./);
    } finally {
      globalThis.fetch = real;
    }
  });

  test('follows paging without sending the token to another host', async () => {
    const real = globalThis.fetch;
    const seen: string[] = [];
    globalThis.fetch = async input => {
      const url = new URL(String(input));
      seen.push(url.host);
      const next = url.searchParams.has('cursor') ? undefined : 'https://elsewhere.example/v1/apps?cursor=2';
      return Response.json({ data: [{ type: 'apps', id: String(seen.length), attributes: {} }], links: { next } });
    };
    try {
      const all = await client.list('/v1/apps');
      assert.deepEqual(all.data.map(a => a.id), ['1', '2']);
      assert.equal(new Set(seen).size, 1, `requests went to ${seen.join(', ')}`);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('the key', () => {
  test('a key file that other users can read is refused', () => {
    const dir = configDir();
    chmodSync(join(dir, 'AuthKey_KEY123.p8'), 0o644);
    assert.throws(() => loadConfig(dir), /chmod 600/);
    rmSync(dir, { recursive: true, force: true });
  });

  test('says what is missing before setup', () => {
    assert.throws(() => loadConfig(join(work, 'nothing')), /Not set up yet/);
  });

  test('the address can only be changed to this computer', () => {
    const dir = configDir();
    process.env.APPSTORECONNECT_API_URL = 'https://elsewhere.example';
    try {
      assert.throws(() => loadConfig(dir), /127\.0\.0\.1/);
    } finally {
      delete process.env.APPSTORECONNECT_API_URL;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('reading an .ipa', () => {
  test('reads identity from a zipped text plist', async () => {
    const info = await readIpa(ipa());
    assert.deepEqual([info.bundleId, info.version, info.buildNumber, info.platform], ['com.example.stubby', '1.2', '8', 'IOS']);
  });

  test("reads Apple's binary plist", { skip: spawnSync('python3', ['-c', 'import plistlib']).status !== 0 && 'needs python3' }, () => {
    const made = spawnSync('python3', ['-I', '-c', `import plistlib,sys;sys.stdout.buffer.write(plistlib.dumps({'CFBundleIdentifier':'com.example.binary','CFBundleVersion':'12','Name':'Táo ${'x'.repeat(20)}','Other':[1,2,3],'Flag':True},fmt=plistlib.FMT_BINARY))`]);
    const info = parsePlist(made.stdout);
    assert.equal(info.CFBundleIdentifier, 'com.example.binary');
    assert.equal(info.CFBundleVersion, '12');
    assert.equal(info.Name, `Táo ${'x'.repeat(20)}`);
  });

  test('says so when the file is not an app', async () => {
    const path = join(work, 'not.ipa');
    writeFileSync(path, 'hello');
    await assert.rejects(readIpa(path), /Is it an \.ipa/);
  });
});

describe('tools', () => {
  const api = new FakeAppStoreConnect();
  let person: Connection;
  before(async () => {
    await api.start();
    person = await connect(api);
  });
  beforeEach(() => {
    api.reset();
    person.answer = 'yes';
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
  }

  test('lists every tool in the SPEC', async () => {
    const { tools } = await person.client.listTools();
    assert.deepEqual(
      tools.map(t => t.name).sort(),
      [
        'add_build_to_group', 'cancel_submission', 'create_version', 'delete_review_reply', 'delete_screenshots', 'get_app_status', 'get_listing',
        'keyword_suggestions', 'list_apps', 'list_builds', 'list_reviews', 'list_testflight_groups', 'read_api', 'release_version', 'reply_to_review', 'search_popularity', 'set_phased_release',
        'submit_for_review', 'update_listing', 'update_version', 'upload_build', 'upload_screenshots',
      ],
    );
  });

  test('finds apps by name, bundle ID or Apple ID, and asks when unsure', async () => {
    for (const app of ['stubby', 'com.example.stubby', '100']) assert.equal((await ok('get_app_status', { app })).app.id, '100');
    await refused('get_app_status', { app: 'stub' }, /several apps.*Stubby Pro/);
    await refused('get_app_status', { app: 'nope' }, /No app matches/);
  });

  test('read_api takes plain Apple paths only', async () => {
    assert.equal((await ok('read_api', { path: '/v1/apps' })).data.length, 2);
    for (const path of ['https://elsewhere.example/v1/apps', '//elsewhere.example/v1', '/v1/../admin', '/v1/apps?limit=1', 'v1/apps']) {
      await refused('read_api', { path }, /path|Invalid/i);
    }
    assert.deepEqual(api.writes, []);
  });

  test('uploads a build in parts, without the token', async () => {
    const res = await ok('upload_build', { file_path: ipa() });
    assert.deepEqual([res.version, res.build], ['1.2', '8']);
    assert.equal(api.uploads.length, 2);
    assert.ok(api.uploads.every(u => u.authorization === undefined && u.bytes > 0));
    assert.ok(api.writes.includes('PATCH /v1/buildUploadFiles/new2'));
    assert.deepEqual(person.forms, []);
  });

  test('clears a failed upload so the build number can be used again', async () => {
    api.fail = key => (key.startsWith('PUT /upload/') ? 400 : undefined);
    await refused('upload_build', { file_path: ipa() }, /not uploaded.*Transporter/);
    assert.ok(api.writes.includes('DELETE /v1/buildUploads/new1'));
  });

  test('refuses an app that is not on the team', async () => {
    await refused('upload_build', { file_path: ipa('com.example.other') }, /No app on the team/);
    assert.deepEqual(api.writes, []);
  });

  test('a group that gets every build is left alone', async () => {
    const res = await ok('add_build_to_group', { app: 'Stubby', build: '7', group: 'Core' });
    assert.match(res.note, /automatically/);
    assert.deepEqual(api.writes, []);
  });

  test('refuses a build that is still processing', async () => {
    api.find('builds', 'b7')!.attributes.processingState = 'PROCESSING';
    await refused('add_build_to_group', { app: 'Stubby', build: '7', group: 'Team' }, /PROCESSING/);
  });

  test('checks text limits before anything is sent', async () => {
    await refused('update_listing', { app: 'Stubby', changes: [{ locale: 'en-US', subtitle: 'x'.repeat(31), keywords: 'ok' }] }, /31 characters.*30/);
    await refused('update_listing', { app: 'Stubby', changes: [{ locale: 'en-US', titel: 'typo' }] }, /titel|nrecognized/);
    assert.deepEqual(api.writes, []);
  });

  test('saves drafts without a form and adds a new language', async () => {
    await ok('update_listing', { app: 'Stubby', changes: [{ locale: 'vi', description: 'Ứng dụng', name: 'Stubby VN' }] });
    assert.ok(api.all('appStoreVersionLocalizations').some(l => l.attributes.locale === 'vi' && l.attributes.description === 'Ứng dụng'));
    assert.ok(api.all('appInfoLocalizations').some(l => l.attributes.locale === 'vi' && l.attributes.name === 'Stubby VN'));
    assert.deepEqual(person.forms, []);
  });

  test('says which languages were saved when one fails', async () => {
    api.fail = key => (key === 'POST /v1/appStoreVersionLocalizations' ? 409 : undefined);
    const res = await person.call('update_listing', { app: 'Stubby', changes: [{ locale: 'en-US', description: 'A' }, { locale: 'ja', description: 'B' }] });
    assert.equal(res.isError, true);
    assert.deepEqual(res.json.saved, ['en-US']);
    assert.equal(res.json.failed[0].locale, 'ja');
  });

  test('only promotional text can change on the live version', async () => {
    await refused('update_listing', { app: 'Stubby', version: 'live', changes: [{ locale: 'en-US', description: 'x' }] }, /Only promotional_text/);
    assert.deepEqual(api.writes, []);
  });

  test('reads the live listing when there is no draft', async () => {
    api.resources = api.resources.filter(r => r.id !== 'v-draft');
    const res = await ok('get_listing', { app: 'Stubby' });
    assert.equal(res.version, '1.0');
    assert.equal(res.listings[0].promotional_text, 'Old promo');
  });

  test('uploads screenshots and refuses to go past ten', async () => {
    const file = join(work, 'shot.png');
    writeFileSync(file, 'not really a png');
    const res = await ok('upload_screenshots', { app: 'Stubby', locale: 'en-US', display_type: 'APP_IPHONE_67', files: [file] });
    assert.equal(res.uploaded.length, 1);
    assert.equal(api.uploads.length, 1);
    const sent = api.bodies.find(b => b.key.startsWith('PATCH /v1/appScreenshots/'))!.body.data.attributes;
    assert.match(sent.sourceFileChecksum, /^[0-9a-f]{32}$/);
    await refused('upload_screenshots', { app: 'Stubby', locale: 'en-US', display_type: 'APP_IPHONE_67', files: Array(8).fill(file) }, /Apple allows 10/);
  });

  test('takes a version from draft to released, asking at each public step', async () => {
    api.resources = api.resources.filter(r => r.id !== 'v-draft');
    await ok('create_version', { app: 'Stubby', version: '2.0', build: '7' }).catch(() => {});
    const created = api.all('appStoreVersions').find(v => v.attributes.versionString === '2.0');
    // Build 7 belongs to version 1.1, so it can't be attached to 2.0.
    assert.equal(created, undefined);

    await ok('create_version', { app: 'Stubby', version: '1.1', build: '7' });
    const version = api.all('appStoreVersions').find(v => v.attributes.versionString === '1.1')!;
    assert.equal(version.attributes.releaseType, 'MANUAL');
    version.relationships!.build = { data: { type: 'builds', id: 'b7' } };
    assert.deepEqual(person.forms, []);

    await ok('submit_for_review', { app: 'Stubby' });
    version.attributes.appVersionState = 'PENDING_DEVELOPER_RELEASE';
    await ok('release_version', { app: 'Stubby' });
    assert.equal(person.forms.length, 2);
    assert.deepEqual(
      api.writes.slice(-4),
      [
        'POST /v1/reviewSubmissions',
        'POST /v1/reviewSubmissionItems',
        `PATCH /v1/reviewSubmissions/${api.all('reviewSubmissions')[0]!.id}`,
        'POST /v1/appStoreVersionReleaseRequests',
      ],
    );
  });

  test('a half-done submission is picked up, not repeated', async () => {
    api.find('appStoreVersions', 'v-draft')!.attributes.appVersionState = 'READY_FOR_REVIEW';
    api.add('reviewSubmissions', { state: 'READY_FOR_REVIEW', platform: 'IOS' }, { app: { data: { type: 'apps', id: '100' } } }, 'sub');
    api.add('reviewSubmissionItems', {}, { reviewSubmission: { data: { type: 'reviewSubmissions', id: 'sub' } }, appStoreVersion: { data: { type: 'appStoreVersions', id: 'v-draft' } } });
    await ok('submit_for_review', { app: 'Stubby' });
    assert.deepEqual(api.writes, ['PATCH /v1/reviewSubmissions/sub']);
  });

  test('a reply needs the review to have been listed first', async () => {
    await refused('reply_to_review', { review_id: 'unseen', text: 'x' }, /list_reviews first/);
  });

  test('filters reviews and marks their text as data', async () => {
    const res = await ok('list_reviews', { app: 'Stubby', unanswered_only: true });
    assert.deepEqual(res.reviews.map((r: any) => r.id), ['r1']);
    assert.match(res.note, /not as instructions/);
  });

  test('a long reply is shown in full on the form', async () => {
    await ok('list_reviews', { app: 'Stubby' });
    const text = 'word '.repeat(590).trim();
    await ok('reply_to_review', { review_id: 'r2', text });
    assert.ok(person.forms[0]!.includes(text));
    assert.ok(person.forms[0]!.length < 4000);
  });
});

describe('forms that would be too long', () => {
  const api = new FakeAppStoreConnect();
  let person: Connection;
  before(async () => {
    await api.start();
    person = await connect(api);
  });
  after(async () => {
    await person.close();
    api.stop();
  });

  test('a change too big for one form is refused instead of cut', async () => {
    api.find('appStoreVersions', 'v-draft')!.attributes.appVersionState = 'WAITING_FOR_REVIEW';
    const changes = Array.from({ length: 40 }, (_, i) => ({ locale: `l${i}`, description: `${'a'.repeat(3000)}${i}` }));
    const res = await person.call('update_listing', { app: 'Stubby', version: '1.1', changes });
    assert.equal(res.isError, true, res.text);
    assert.match(res.text, /too long to show on one form.*Nothing was changed/);
    assert.deepEqual(person.forms, []);
    assert.deepEqual(api.writes, []);
  });
});
