import { z } from 'zod';
import type { Ref } from '../client.ts';
import { confirm } from '../../../shared/confirm.ts';
import { appArg, findApp, findBuild, findVersion, listVersions, platformArg, type App, type Version } from '../lookup.ts';
import { DRAFT, PUBLIC, result, type Deps } from '../tool.ts';

const releaseArg = z
  .enum(['manual', 'after_approval', 'scheduled'])
  .describe('manual: waits for release_version after approval. after_approval: goes live as soon as Apple approves. scheduled: goes live on release_date');
const releaseDateArg = z.iso.datetime({ offset: true }).optional().describe('For scheduled releases, on the hour, for example 2027-01-15T09:00:00+07:00');

const RELEASE_TYPES = { manual: 'MANUAL', after_approval: 'AFTER_APPROVAL', scheduled: 'SCHEDULED' } as const;
const IN_REVIEW = ['WAITING_FOR_REVIEW', 'IN_REVIEW', 'UNRESOLVED_ISSUES'];

export function describeRelease(version: Pick<Version, 'releaseType' | 'releaseDate'>): string {
  if (version.releaseType === 'AFTER_APPROVAL') return 'goes live by itself as soon as Apple approves it';
  if (version.releaseType === 'SCHEDULED') return `goes live by itself after approval, on ${version.releaseDate}`;
  return 'waits for you to release it after approval';
}

export function registerVersions({ server, api }: Deps): void {
  server.registerTool(
    'create_version',
    {
      description: 'Create a new draft version of an app. Only the team sees it until it is submitted and released.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        version: z.string().describe('Version number, for example 2.1.0'),
        build: z.string().optional().describe('Build number to attach'),
        release: releaseArg.default('manual'),
        release_date: releaseDateArg,
        copyright: z.string().optional(),
      }),
      annotations: DRAFT,
    },
    async args => {
      const app = await findApp(api, args.app);
      const build = args.build ? await findBuild(api, app, args.platform, args.build, args.version) : undefined;
      const { data } = await api.post('/v1/appStoreVersions', {
        type: 'appStoreVersions',
        attributes: {
          platform: args.platform,
          versionString: args.version,
          copyright: args.copyright,
          ...releaseAttributes(args.release, args.release_date),
        },
        relationships: {
          app: { data: { type: 'apps', id: app.id } },
          ...(build ? { build: { data: { type: 'builds', id: build.id } } } : {}),
        },
      });
      return result({ created: data.attributes.versionString, app: app.name, platform: args.platform, state: data.attributes.appVersionState, build: args.build, release: args.release });
    },
  );

  server.registerTool(
    'update_version',
    {
      description: 'Change the draft version: its number, attached build, release setting or copyright. A version that is no longer a draft needs the person\'s yes on a form.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        version: z.string().default('draft').describe('"draft" or a version number'),
        new_version: z.string().optional(),
        build: z.string().optional().describe('Build number to attach'),
        release: releaseArg.optional(),
        release_date: releaseDateArg,
        copyright: z.string().optional(),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const version = await findVersion(api, app, args.platform, args.version);
      const build = args.build ? await findBuild(api, app, args.platform, args.build, args.new_version ?? version.number) : undefined;
      const attributes = {
        versionString: args.new_version,
        copyright: args.copyright,
        ...(args.release ? releaseAttributes(args.release, args.release_date) : {}),
      };
      const changes = [
        args.new_version && `version number to ${args.new_version}`,
        args.build && `build to ${args.build}`,
        args.release && `release setting, so it ${describeRelease({ releaseType: RELEASE_TYPES[args.release], releaseDate: args.release_date })}`,
        args.copyright && `copyright to "${args.copyright}"`,
      ].filter(Boolean);
      if (!changes.length) throw new Error('Nothing to change was given.');

      if (!version.isDraft) {
        const { stop } = await confirm(server, ctx, {
          lines: [header(app, version), `Change: ${changes.join('; ')}.`, `Who sees it: this version is no longer a draft (${version.state}).`],
          exact: [version.id, attributes, build?.id],
        });
        if (stop) return stop;
      }
      await api.patch(`/v1/appStoreVersions/${version.id}`, {
        type: 'appStoreVersions',
        id: version.id,
        attributes,
        ...(build ? { relationships: { build: { data: { type: 'builds', id: build.id } } } } : {}),
      });
      return result({ updated: args.new_version ?? version.number, app: app.name, changes });
    },
  );

  server.registerTool(
    'submit_for_review',
    {
      description: 'Send the draft version to App Review. The person is asked on a form first.',
      inputSchema: z.object({ app: appArg, platform: platformArg, version: z.string().default('draft').describe('"draft" or a version number') }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      // READY_FOR_REVIEW means an earlier attempt added the version but never sent it.
      const versions = await listVersions(api, app, args.platform);
      const version =
        (args.version === 'draft' && versions.find(v => v.state === 'READY_FOR_REVIEW')) || (await findVersion(api, app, args.platform, args.version));
      if (!version.build) throw new Error(`Version ${version.number} has no build attached. Attach one with update_version.`);

      const open = await api.list(
        '/v1/reviewSubmissions',
        { 'filter[app]': app.id, 'filter[platform]': args.platform, 'filter[state]': 'READY_FOR_REVIEW', include: 'items' },
        1,
      );
      const submission = open.data[0];
      const items = submission ? (await api.list(`/v1/reviewSubmissions/${submission.id}/items`, { include: 'appStoreVersion' })).data : [];
      const hasVersion = items.some(i => (i.relationships?.appStoreVersion?.data as Ref | undefined)?.id === version.id);
      const others = items.length - (hasVersion ? 1 : 0);

      const { stop } = await confirm(server, ctx, {
        lines: [
          header(app, version),
          `Change: submit version ${version.number}, build ${version.build.number}, to App Review.`,
          ...(others ? [`Also sent: ${others} other item(s) already waiting in the same submission.`] : []),
          `After approval: it ${describeRelease(version)}.`,
          `Who sees it: Apple's reviewers now, then everyone on the App Store once it is live.`,
        ],
        exact: [version.id, version.build.id, submission?.id, items.map(i => i.id)],
      });
      if (stop) return stop;

      const submissionId =
        submission?.id ??
        (
          await api.post('/v1/reviewSubmissions', {
            type: 'reviewSubmissions',
            attributes: { platform: args.platform },
            relationships: { app: { data: { type: 'apps', id: app.id } } },
          })
        ).data.id;
      if (!hasVersion) {
        await api.post('/v1/reviewSubmissionItems', {
          type: 'reviewSubmissionItems',
          relationships: {
            reviewSubmission: { data: { type: 'reviewSubmissions', id: submissionId } },
            appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } },
          },
        });
      }
      const sent = await api.patch(`/v1/reviewSubmissions/${submissionId}`, { type: 'reviewSubmissions', id: submissionId, attributes: { submitted: true } });
      return result({ submitted: version.number, app: app.name, state: sent.data.attributes.state, afterApproval: describeRelease(version) });
    },
  );

  server.registerTool(
    'cancel_submission',
    {
      description: 'Withdraw a submission from App Review. The person is asked on a form first.',
      inputSchema: z.object({ app: appArg, platform: platformArg }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const { data } = await api.list('/v1/reviewSubmissions', { 'filter[app]': app.id, 'filter[platform]': args.platform, 'filter[state]': IN_REVIEW.join(',') }, 2);
      const submission = data[0];
      if (!submission) throw new Error(`${app.name} has nothing in review for ${args.platform}.`);
      if (data.length > 1) throw new Error(`${app.name} has several submissions in review. Withdraw the right one in App Store Connect.`);
      const { stop } = await confirm(server, ctx, {
        lines: [
          `App: ${app.name} (${app.bundleId}), ${args.platform}.`,
          `Change: withdraw the submission sent on ${submission.attributes.submittedDate} from App Review (now ${submission.attributes.state}).`,
          'Effect: it loses its place in the queue. You can submit it again later.',
        ],
        exact: submission.id,
      });
      if (stop) return stop;
      const { data: after } = await api.patch(`/v1/reviewSubmissions/${submission.id}`, { type: 'reviewSubmissions', id: submission.id, attributes: { canceled: true } });
      return result({ app: app.name, state: after.attributes.state });
    },
  );

  server.registerTool(
    'release_version',
    {
      description: 'Put an approved version on the App Store. The person is asked on a form first.',
      inputSchema: z.object({ app: appArg, platform: platformArg }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const version = (await listVersions(api, app, args.platform)).find(v => v.state === 'PENDING_DEVELOPER_RELEASE');
      if (!version) throw new Error(`${app.name} has no approved version waiting for release on ${args.platform}.`);
      const { stop } = await confirm(server, ctx, {
        lines: [
          header(app, version),
          `Change: release version ${version.number}, build ${version.build?.number}, on the App Store.`,
          version.phasedRelease
            ? 'Who sees it: everyone can download it, and automatic updates reach people gradually over 7 days.'
            : 'Who sees it: everyone at once. No phased release is set.',
          "This can't be undone.",
        ],
        exact: [version.id, version.phasedRelease],
      });
      if (stop) return stop;
      await api.post('/v1/appStoreVersionReleaseRequests', {
        type: 'appStoreVersionReleaseRequests',
        relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } } },
      });
      return result({ released: version.number, app: app.name, phased: Boolean(version.phasedRelease) });
    },
  );

  server.registerTool(
    'set_phased_release',
    {
      description:
        'Turn on, turn off, pause, resume or finish the 7-day phased release of an update. Turn it on before the version is released. The person is asked on a form first.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        version: z.string().describe('"draft", "live" or a version number'),
        action: z.enum(['turn_on', 'turn_off', 'pause', 'resume', 'finish']),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const version = await findVersion(api, app, args.platform, args.version);
      const phased = version.phasedRelease;
      if (args.action === 'turn_on' ? phased : !phased) {
        throw new Error(`Version ${version.number} ${phased ? `already has a phased release (${phased.state})` : 'has no phased release'}.`);
      }
      const effect = {
        turn_on: 'automatic updates will reach people gradually over 7 days after release',
        turn_off: 'automatic updates will reach everyone at once after release',
        pause: 'no more people get the update automatically until you resume',
        resume: 'the gradual rollout continues',
        finish: "the update goes to everyone now, which can't be undone",
      }[args.action];
      const { stop } = await confirm(server, ctx, {
        lines: [header(app, version), `Change: ${args.action.replace('_', ' ')} the phased release${phased ? ` (now ${phased.state})` : ''}.`, `Effect: ${effect}.`],
        exact: [version.id, phased, args.action],
      });
      if (stop) return stop;

      if (args.action === 'turn_on') {
        await api.post('/v1/appStoreVersionPhasedReleases', {
          type: 'appStoreVersionPhasedReleases',
          attributes: { phasedReleaseState: 'INACTIVE' },
          relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } } },
        });
      } else if (args.action === 'turn_off') {
        await api.delete(`/v1/appStoreVersionPhasedReleases/${phased!.id}`);
      } else {
        const phasedReleaseState = { pause: 'PAUSED', resume: 'ACTIVE', finish: 'COMPLETE' }[args.action];
        await api.patch(`/v1/appStoreVersionPhasedReleases/${phased!.id}`, { type: 'appStoreVersionPhasedReleases', id: phased!.id, attributes: { phasedReleaseState } });
      }
      return result({ app: app.name, version: version.number, phasedRelease: args.action });
    },
  );
}

function header(app: App, version: Version): string {
  return `App: ${app.name} (${app.bundleId}), version ${version.number} for ${version.platform}.`;
}

function releaseAttributes(release: keyof typeof RELEASE_TYPES, date?: string) {
  if ((release === 'scheduled') !== Boolean(date)) throw new Error('Give release_date for a scheduled release, and only then.');
  return { releaseType: RELEASE_TYPES[release], earliestReleaseDate: date ?? null };
}
