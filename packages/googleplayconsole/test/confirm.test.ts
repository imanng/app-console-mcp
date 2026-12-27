/** Every row of the confirmation table in docs/SPEC.md, answered every way. */
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { FakeGooglePlay } from './fake-api.ts';
import { testFiles } from './files.ts';
import { configDir, connect, ERAS, transport, type Connection } from './harness.ts';

const files = testFiles();
after(() => files.remove());

interface Row {
  name: string;
  tool: string;
  args: Record<string, unknown>;
  setup?: (api: FakeGooglePlay) => void;
  /** Text the form must show. */
  shows: RegExp[];
  /** Something that changes while the form is open and makes the yes stale. */
  change: (api: FakeGooglePlay) => void;
  /** What must be true after a yes. */
  done: (api: FakeGooglePlay) => void;
}

const releaseElsewhere = (track: string) => (api: FakeGooglePlay) => {
  api.state.tracks.find(t => t.track === track)!.releases = [{ versionCodes: ['99'], status: 'completed' }];
};
const staged = (status: 'inProgress' | 'halted') => (api: FakeGooglePlay) => {
  api.state.tracks[0]!.releases = [
    { versionCodes: ['11'], status, userFraction: 0.1 },
    { versionCodes: ['10'], status: 'completed' },
  ];
};

const rows: Row[] = [
  ...(['production', 'alpha', 'beta'] as const).map(track => ({
    name: `release to ${track}`,
    tool: 'create_release',
    args: { app: 'Stubby', track, version_codes: [12], release_notes: [{ language: 'en-US', text: 'Dark mode' }] },
    shows: [/Stubby \(com\.example\.stubby\)/, /version code 12/, /Dark mode/, /after|After/],
    change: releaseElsewhere(track),
    done: (api: FakeGooglePlay) => assert.deepEqual(api.releases(track), [{ versionCodes: ['12'], releaseNotes: [{ language: 'en-US', text: 'Dark mode' }], status: 'completed' }]),
  })),
  {
    name: 'promote to production',
    tool: 'promote_release',
    args: { app: 'Stubby', from: 'internal', to: 'production', rollout_percent: 10 },
    shows: [/everyone on Google Play/, /version code 11, rolling out to 10% of users/, /Now on this track: version code 10/, /Faster start/],
    change: releaseElsewhere('qa'),
    done: api => assert.deepEqual(api.releases('production').map(r => [r.versionCodes[0], r.status, r.userFraction]), [['11', 'inProgress', 0.1], ['10', 'completed', undefined]]),
  },
  ...(
    [
      ['raise', 'inProgress', { percent: 50 }, [['11', 'inProgress', 0.5], ['10', 'completed', undefined]]],
      ['halt', 'inProgress', {}, [['11', 'halted', 0.1], ['10', 'completed', undefined]]],
      ['resume', 'halted', {}, [['11', 'inProgress', 0.1], ['10', 'completed', undefined]]],
      ['complete', 'inProgress', {}, [['11', 'completed', undefined]]],
    ] as const
  ).map(([action, status, extra, after]) => ({
    name: `rollout: ${action}`,
    tool: 'update_rollout',
    args: { app: 'Stubby', track: 'production', action, ...extra },
    setup: staged(status),
    shows: [new RegExp(`${action} the rollout`), /10% of users/],
    change: (api: FakeGooglePlay) => void (api.releases('production')[0].userFraction = 0.2),
    done: (api: FakeGooglePlay) => assert.deepEqual(api.releases('production').map(r => [r.versionCodes[0], r.status, r.userFraction]), after),
  })),
  {
    name: 'change listing text',
    tool: 'update_listing',
    args: { app: 'Stubby', changes: [{ language: 'en-US', short_description: 'Never lose a stub' }] },
    shows: [/Keeps your stubs/, /Never lose a stub/, /everyone on Google Play/i],
    change: api => void (api.state.listings['en-US'].shortDescription = 'Edited in Play Console'),
    done: api => assert.equal(api.state.listings['en-US'].shortDescription, 'Never lose a stub'),
  },
  {
    name: 'add images',
    tool: 'upload_images',
    args: { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', files: [files.png, files.jpg], mode: 'add' },
    shows: [/add 2 phoneScreenshots to the 2 there now/, /one\.png/, /two\.jpg/, /made with AI/],
    change: api => void api.state.images['en-US/phoneScreenshots']!.pop(),
    done: api => assert.equal(api.state.images['en-US/phoneScreenshots']!.length, 4),
  },
  {
    name: 'replace images',
    tool: 'upload_images',
    args: { app: 'Stubby', language: 'en-US', image_type: 'icon', files: [files.png], mode: 'replace' },
    shows: [/replace all 1 icon with these 1/],
    change: api => void (api.state.images['en-US/icon'] = []),
    done: api => assert.deepEqual(api.state.images['en-US/icon']!.map(i => i.sha256), ['new']),
  },
  {
    name: 'delete images',
    tool: 'delete_images',
    args: { app: 'Stubby', language: 'en-US', image_type: 'phoneScreenshots', ids: ['p1'] },
    shows: [/delete 1 of 2 phoneScreenshots/, /image 1 \(p1\)/],
    change: api => void (api.state.images['en-US/phoneScreenshots']![0]!.sha256 = 'other'),
    done: api => assert.deepEqual(api.state.images['en-US/phoneScreenshots']!.map(i => i.id), ['p2']),
  },
  {
    name: 'publish a review reply',
    tool: 'reply_to_review',
    args: { app: 'Stubby', review_id: 'gp:r1', text: 'Sorry, fixed in 1.1.' },
    shows: [/2 of 5 stars/, /It crashes on start/, /Sorry, fixed in 1\.1/],
    change: api => void (api.reviews[0]!.comments[0].userComment.text = 'Edited by the customer'),
    done: api => assert.equal(api.reviews[0]!.comments[1].developerComment.text, 'Sorry, fixed in 1.1.'),
  },
  {
    name: 'replace a review reply',
    tool: 'reply_to_review',
    args: { app: 'Stubby', review_id: 'r2', text: 'Glad to hear it.' },
    shows: [/replace your reply/, /Love it/, /Thank you!/, /Glad to hear it/],
    change: api => void (api.reviews[1]!.comments[1].developerComment.text = 'Edited elsewhere'),
    done: api => assert.equal(api.reviews[1]!.comments[1].developerComment.text, 'Glad to hear it.'),
  },
];

for (const era of ERAS) {
  describe(`forms, protocol ${era}`, () => {
    const api = new FakeGooglePlay();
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

    function prepare(row: Pick<Row, 'setup'>) {
      api.reset();
      row.setup?.(api);
      person.forms.length = 0;
      person.meanwhile = undefined;
      person.answer = 'yes';
      person.picks = { track: 'qa', ai: 'Not made with AI' };
    }
    const unchanged = () => {
      assert.deepEqual(api.writes, []);
      assert.equal(api.openEdits.size, 0, 'the edit is thrown away');
    };

    for (const row of rows) {
      test(`${row.name}: yes does it`, async () => {
        prepare(row);
        const res = await person.call(row.tool, row.args);
        assert.equal(res.isError, false, res.text);
        assert.equal(person.forms.length, 1, 'exactly one form');
        for (const pattern of row.shows) assert.match(person.forms[0]!.message, pattern);
        assert.equal(api.writes.length, 1);
        assert.ok(api.commits.every(c => c.get('changesInReviewBehavior') === 'ERROR_IF_IN_REVIEW'));
        row.done(api);
      });

      for (const answer of ['no', 'decline', 'closed'] as const) {
        test(`${row.name}: ${answer} changes nothing`, async () => {
          prepare(row);
          person.answer = answer;
          const res = await person.call(row.tool, row.args);
          assert.equal(res.isError, true, res.text);
          assert.match(res.text, /Nothing was changed/);
          assert.equal(person.forms.length, 1);
          unchanged();
        });
      }

      test(`${row.name}: without forms nothing changes`, async () => {
        prepare(row);
        const res = await noForms.call(row.tool, row.args);
        assert.equal(res.isError, true, res.text);
        assert.match(res.text, /can't show one.*Nothing was changed/);
        unchanged();
      });

      test(`${row.name}: a change made while the form is open voids the yes`, async () => {
        prepare(row);
        person.meanwhile = () => row.change(api);
        const res = await person.call(row.tool, row.args);
        assert.equal(res.isError, true, res.text);
        assert.match(res.text, /changed after the form was shown/);
        unchanged();
      });
    }

    test('actions without a form never open one', async () => {
      prepare({});
      const calls: [string, Record<string, unknown>][] = [
        ['list_apps', {}],
        ['get_app_status', { app: 'Stubby' }],
        ['list_bundles', { app: 'Stubby' }],
        ['get_listing', { app: 'Stubby' }],
        ['list_reviews', { app: 'Stubby' }],
        ['read_api', { path: `/androidpublisher/v3/applications/com.example.stubby/reviews` }],
        ['upload_bundle', { app: 'Stubby', file_path: files.aab, release_notes: [{ language: 'en-US', text: 'Notes' }] }],
        ['create_release', { app: 'Stubby', track: 'internal', version_codes: [12] }],
      ];
      for (const [name, args] of calls) {
        const res = await person.call(name, args);
        assert.equal(res.isError, false, `${name}: ${res.text}`);
      }
      assert.deepEqual(person.forms, []);
      assert.deepEqual(api.releases('qa').map(r => r.versionCodes), [['12']]);
    });

    describe('when the internal track can\'t be told apart', () => {
      const both = (api: FakeGooglePlay) => void api.state.tracks.push({ track: 'internal' });
      const neither = (api: FakeGooglePlay) => void (api.state.tracks = api.state.tracks.filter(t => t.track !== 'qa'));
      const upload = { app: 'Stubby', file_path: files.aab };

      for (const [name, setup] of [['both names exist', both], ['neither name exists', neither]] as const) {
        test(`${name}: the person picks, then the upload goes there`, async () => {
          prepare({ setup });
          person.picks.track = 'internal';
          const res = await person.call('upload_bundle', upload);
          assert.equal(res.isError, false, res.text);
          assert.equal(person.forms.length, 1);
          assert.deepEqual(person.forms[0]!.fields, ['track']);
          assert.deepEqual(api.releases('internal').map(r => r.versionCodes), [['13']]);
        });
      }

      for (const answer of ['no', 'decline', 'closed'] as const) {
        test(`${answer} uploads nothing`, async () => {
          prepare({ setup: both });
          person.answer = answer;
          const res = await person.call('upload_bundle', upload);
          assert.equal(res.isError, true, res.text);
          assert.deepEqual(api.uploads, []);
          unchanged();
        });
      }

      test('without forms nothing is uploaded', async () => {
        prepare({ setup: both });
        const res = await noForms.call('upload_bundle', upload);
        assert.equal(res.isError, true, res.text);
        assert.deepEqual(api.uploads, []);
        unchanged();
      });

      test('naming qa still asks, because it may not be the internal one', async () => {
        prepare({ setup: both });
        person.answer = 'no';
        const res = await person.call('create_release', { app: 'Stubby', track: 'qa', version_codes: [12] });
        assert.equal(res.isError, true, res.text);
        assert.equal(person.forms.length, 1);
        unchanged();
      });
    });
  });
}

describe('a yes works once', () => {
  const api = new FakeGooglePlay();
  const dir = configDir();
  before(() => api.start());
  after(() => {
    api.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  test('replaying an answered form does nothing', async () => {
    const client = new Client({ name: 'replay', version: '1' }, { capabilities: { elicitation: { form: {} } }, versionNegotiation: { mode: 'auto' }, inputRequired: { autoFulfill: false } });
    await client.connect(transport(api, dir));
    const params = { name: 'create_release', arguments: { app: 'Stubby', track: 'production', version_codes: [12] } };
    const asked: any = await client.callTool(params, { allowInputRequired: true });
    assert.equal(asked.resultType, 'input_required', JSON.stringify(asked));
    const answered = { ...params, requestState: asked.requestState, inputResponses: { form: { action: 'accept', content: { answer: 'Yes, do it' } } } };
    const first: any = await client.callTool(answered, { allowInputRequired: true });
    assert.notEqual(first.isError, true, JSON.stringify(first));
    assert.deepEqual(api.writes, ['commit']);
    // Put the track back, so that only the used-up form stands in the way.
    api.reset();
    const second: any = await client.callTool(answered, { allowInputRequired: true });
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /already used/);
    assert.deepEqual(api.writes, []);

    const forged = { ...answered, requestState: `${asked.requestState.slice(0, -4)}AAAA` };
    await assert.rejects(client.callTool(forged, { allowInputRequired: true }), /requestState/);
    assert.deepEqual(api.writes, []);
    await client.close();
  });
});
