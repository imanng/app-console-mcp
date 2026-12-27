/** Every row of the confirmation table in docs/features/261227-mcp-server/SPEC.md, answered every way. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { FakeAppStoreConnect } from './fake-api.ts';
import { configDir, connect, ERAS, type Connection } from './harness.ts';

interface Row {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  setup?: (api: FakeAppStoreConnect) => void;
  /** A request that must be sent after a yes. */
  write: string;
  /** Text the form must show. */
  shows: RegExp[];
  /** Something that changes while the form is open and makes the yes stale. */
  change: (api: FakeAppStoreConnect) => void;
  /** A tool that must run first. */
  first?: { tool: string; args: Record<string, unknown> };
}

const set = (type: string, id: string, attributes: Record<string, unknown>) => (api: FakeAppStoreConnect) => {
  Object.assign(api.find(type, id)!.attributes, attributes);
};
const inState = (state: string) => set('appStoreVersions', 'v-draft', { appVersionState: state });
const phased = (state: string) => (api: FakeAppStoreConnect) => {
  api.add('appStoreVersionPhasedReleases', { phasedReleaseState: state }, {}, 'ph');
  api.find('appStoreVersions', 'v-draft')!.relationships!.appStoreVersionPhasedRelease = { data: { type: 'appStoreVersionPhasedReleases', id: 'ph' } };
};
const renumber = set('appStoreVersions', 'v-draft', { versionString: '9.9' });

const rows: Row[] = [
  {
    name: 'give a build to external testers',
    tool: 'add_build_to_group',
    args: { app: 'Stubby', build: '7', group: 'Friends', what_to_test: 'Try the new home screen' },
    write: 'POST /v1/betaGroups/g-ext/relationships/builds',
    shows: [/Stubby \(com\.example\.stubby\)/, /Friends/, /beta review/, /Try the new home screen/, /outside your team/],
    change: api => void api.add('betaAppReviewSubmissions', {}, { build: { data: { type: 'builds', id: 'b7' } } }),
  },
  {
    name: 'change tester notes that external testers already see',
    tool: 'add_build_to_group',
    args: { app: 'Stubby', build: '7', group: 'Team', what_to_test: 'New notes' },
    setup: api => void api.find('betaGroups', 'g-ext')!.relationships!.builds!.data.push({ type: 'builds', id: 'b7' }),
    write: 'POST /v1/betaBuildLocalizations',
    shows: [/New notes/, /outside testers already have/],
    change: set('apps', '100', { name: 'Stubby!', bundleId: 'com.example.other' }),
  },
  {
    name: 'change promotional text on the live version',
    tool: 'update_listing',
    args: { app: 'Stubby', version: 'live', changes: [{ locale: 'en-US', promotional_text: 'Half price' }] },
    write: 'PATCH /v1/appStoreVersionLocalizations/vl-live',
    shows: [/Old promo/, /Half price/, /everyone on the App Store/],
    change: set('appStoreVersionLocalizations', 'vl-live', { promotionalText: 'Edited elsewhere' }),
  },
  {
    name: 'change the text of a version in review',
    tool: 'update_listing',
    args: { app: 'Stubby', version: '1.1', changes: [{ locale: 'en-US', description: 'New description' }] },
    setup: inState('WAITING_FOR_REVIEW'),
    write: 'PATCH /v1/appStoreVersionLocalizations/vl-draft',
    shows: [/New description/, /no longer a draft/],
    change: set('appStoreVersionLocalizations', 'vl-draft', { description: 'Edited elsewhere' }),
  },
  {
    name: 'change the settings of a version in review',
    tool: 'update_version',
    args: { app: 'Stubby', version: '1.1', release: 'after_approval' },
    setup: inState('WAITING_FOR_REVIEW'),
    write: 'PATCH /v1/appStoreVersions/v-draft',
    shows: [/goes live by itself/, /no longer a draft/],
    change: inState('IN_REVIEW'),
  },
  {
    name: 'submit for App Review',
    tool: 'submit_for_review',
    args: { app: 'Stubby' },
    write: 'PATCH /v1/reviewSubmissions/',
    shows: [/submit version 1\.1, build 7/, /waits for you to release/],
    change: renumber,
  },
  {
    name: 'withdraw a submission',
    tool: 'cancel_submission',
    args: { app: 'Stubby' },
    setup: api => void api.add('reviewSubmissions', { state: 'WAITING_FOR_REVIEW', platform: 'IOS', submittedDate: '2026-12-20' }, { app: { data: { type: 'apps', id: '100' } } }, 'sub'),
    write: 'PATCH /v1/reviewSubmissions/sub',
    shows: [/withdraw/],
    change: set('reviewSubmissions', 'sub', { state: 'IN_REVIEW' }),
  },
  {
    name: 'release an approved version',
    tool: 'release_version',
    args: { app: 'Stubby' },
    setup: inState('PENDING_DEVELOPER_RELEASE'),
    write: 'POST /v1/appStoreVersionReleaseRequests',
    shows: [/release version 1\.1, build 7/, /everyone at once/, /can't be undone/],
    change: phased('INACTIVE'),
  },
  ...(
    [
      ['turn_on', undefined, 'POST /v1/appStoreVersionPhasedReleases'],
      ['turn_off', 'INACTIVE', 'DELETE /v1/appStoreVersionPhasedReleases/ph'],
      ['pause', 'ACTIVE', 'PATCH /v1/appStoreVersionPhasedReleases/ph'],
      ['resume', 'PAUSED', 'PATCH /v1/appStoreVersionPhasedReleases/ph'],
      ['finish', 'ACTIVE', 'PATCH /v1/appStoreVersionPhasedReleases/ph'],
    ] as const
  ).map(([action, state, write]) => ({
    name: `phased release: ${action}`,
    tool: 'set_phased_release',
    args: { app: 'Stubby', version: '1.1', action },
    setup: state ? phased(state) : undefined,
    write,
    shows: [new RegExp(action.replace('_', ' '))],
    change: renumber,
  })),
  {
    name: 'publish a review reply',
    tool: 'reply_to_review',
    args: { review_id: 'r1', text: 'Sorry, fixed in 1.1.' },
    first: { tool: 'list_reviews', args: { app: 'Stubby' } },
    write: 'POST /v1/customerReviewResponses',
    shows: [/2 of 5 stars/, /It crashes on start/, /Sorry, fixed in 1\.1/, /everyone on the App Store/],
    change: set('customerReviews', 'r1', { body: 'Edited by the customer' }),
  },
  {
    name: 'replace a review reply',
    tool: 'reply_to_review',
    args: { review_id: 'r2', text: 'Glad to hear it.' },
    first: { tool: 'list_reviews', args: { app: 'Stubby' } },
    write: 'POST /v1/customerReviewResponses',
    shows: [/Thank you!/, /Glad to hear it/],
    change: set('customerReviewResponses', 'reply2', { responseBody: 'Edited elsewhere' }),
  },
  {
    name: 'remove a review reply',
    tool: 'delete_review_reply',
    args: { review_id: 'r2' },
    first: { tool: 'list_reviews', args: { app: 'Stubby' } },
    write: 'DELETE /v1/customerReviewResponses/reply2',
    shows: [/remove your reply/, /Thank you!/],
    change: set('customerReviewResponses', 'reply2', { responseBody: 'Edited elsewhere' }),
  },
  {
    name: 'delete draft screenshots',
    tool: 'delete_screenshots',
    args: { app: 'Stubby', locale: 'en-US', display_type: 'APP_IPHONE_67', ids: ['s1'] },
    write: 'DELETE /v1/appScreenshots/s1',
    shows: [/delete 1 of 2 screenshots/, /home\.png/],
    change: set('appScreenshots', 's1', { fileName: 'other.png' }),
  },
];

for (const era of ERAS) {
  describe(`forms, protocol ${era}`, () => {
    const api = new FakeAppStoreConnect();
    let person: Connection;
    let noForms: Connection;

    before(async () => {
      await api.start();
      person = await connect(api, { era });
      noForms = await connect(api, { era, forms: false });
    });
    after(async () => {
      await person.close();
      await noForms.close();
      api.stop();
    });

    async function prepare(row: Row, connection: Connection) {
      api.reset();
      row.setup?.(api);
      if (row.first) await connection.call(row.first.tool, row.first.args);
      person.forms.length = 0;
      person.meanwhile = undefined;
    }

    for (const row of rows) {
      test(`${row.name}: yes does it`, async () => {
        await prepare(row, person);
        person.answer = 'yes';
        const res = await person.call(row.tool, row.args);
        assert.equal(res.isError, false, res.text);
        assert.equal(person.forms.length, 1, 'exactly one form');
        for (const pattern of row.shows) assert.match(person.forms[0]!, pattern);
        assert.ok(api.writes.some(w => w.startsWith(row.write)), `expected ${row.write}, got ${api.writes.join(', ')}`);
      });

      for (const answer of ['no', 'decline', 'closed'] as const) {
        test(`${row.name}: ${answer} changes nothing`, async () => {
          await prepare(row, person);
          person.answer = answer;
          const res = await person.call(row.tool, row.args);
          assert.equal(res.isError, true, res.text);
          assert.match(res.text, /Nothing was changed/);
          assert.equal(person.forms.length, 1);
          assert.deepEqual(api.writes, []);
        });
      }

      test(`${row.name}: without forms nothing changes`, async () => {
        await prepare(row, noForms);
        const res = await noForms.call(row.tool, row.args);
        assert.equal(res.isError, true, res.text);
        assert.match(res.text, /can't show one.*Nothing was changed/);
        assert.deepEqual(api.writes, []);
      });

      test(`${row.name}: a change made while the form is open voids the yes`, async () => {
        await prepare(row, person);
        person.answer = 'yes';
        person.meanwhile = () => row.change(api);
        const res = await person.call(row.tool, row.args);
        assert.equal(res.isError, true, res.text);
        assert.deepEqual(api.writes, []);
      });
    }

    test('actions without a form never open one', async () => {
      api.reset();
      person.forms.length = 0;
      person.meanwhile = undefined;
      const calls: [string, Record<string, unknown>][] = [
        ['list_apps', {}],
        ['get_app_status', { app: 'Stubby' }],
        ['list_builds', { app: 'Stubby' }],
        ['list_testflight_groups', { app: 'Stubby' }],
        ['get_listing', { app: 'Stubby', screenshots: true }],
        ['list_reviews', { app: 'Stubby' }],
        ['read_api', { path: '/v1/apps' }],
        ['update_listing', { app: 'Stubby', changes: [{ locale: 'en-US', subtitle: 'New subtitle', whats_new: 'Faster' }] }],
        ['update_version', { app: 'Stubby', release: 'manual' }],
        ['add_build_to_group', { app: 'Stubby', build: '7', group: 'Team', what_to_test: 'Notes' }],
      ];
      for (const [name, args] of calls) {
        const res = await person.call(name, args);
        assert.equal(res.isError, false, `${name}: ${res.text}`);
      }
      assert.deepEqual(person.forms, []);
    });
  });
}

describe('a yes works once', () => {
  const api = new FakeAppStoreConnect();
  const dir = configDir();
  before(() => api.start());
  after(() => api.stop());

  test('replaying an answered form does nothing', async () => {
    const { Client } = await import('@modelcontextprotocol/client');
    const { getDefaultEnvironment, StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');
    const client = new Client({ name: 'replay', version: '1' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' }, inputRequired: { autoFulfill: false } });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dirname, '../bin.js')],
        env: { ...getDefaultEnvironment(), APPSTORECONNECT_API_URL: api.url, APPSTORECONNECT_CONFIG_DIR: dir },
      }),
    );
    const params = { name: 'submit_for_review', arguments: { app: 'Stubby' } };
    const asked: any = await client.callTool(params, { allowInputRequired: true });
    assert.equal(asked.resultType, 'input_required', JSON.stringify(asked));
    const answered = { ...params, requestState: asked.requestState, inputResponses: { form: { action: 'accept', content: { answer: 'Yes, do it' } } } };
    const first: any = await client.callTool(answered, { allowInputRequired: true });
    assert.notEqual(first.isError, true, JSON.stringify(first));
    const sent = api.writes.length;
    // Put the version back, so that only the used-up form stands in the way.
    api.reset();
    const second: any = await client.callTool(answered, { allowInputRequired: true });
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /already used/);
    assert.deepEqual(api.writes, []);
    assert.ok(sent > 0);

    const forged = { ...answered, requestState: `${asked.requestState.slice(0, -4)}AAAA` };
    await assert.rejects(client.callTool(forged, { allowInputRequired: true }), /requestState/);
    assert.deepEqual(api.writes, []);
    await client.close();
    writeFileSync(join(dir, 'done'), '');
  });
});
