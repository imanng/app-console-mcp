import { basename } from 'node:path';
import { z } from 'zod';
import { ApiError, type Ref, type UploadOperation } from '../client.ts';
import { confirm, quote } from '../../../shared/confirm.ts';
import { readIpa } from '../ipa.ts';
import { appArg, findApp, findBuild, listApps, platformArg } from '../lookup.ts';
import { DRAFT, message, progress, PUBLIC, READ, result, type Deps } from '../tool.ts';

export function registerBuilds({ server, api }: Deps): void {
  server.registerTool(
    'list_builds',
    {
      description:
        'List recent builds of an app, with their TestFlight groups, and uploads that Apple is still processing or refused. ' +
        'If "encryptionAnswered" is false, the export compliance question must be answered in App Store Connect before testing.',
      inputSchema: z.object({ app: appArg, platform: platformArg.removeDefault().optional().describe('Default: every platform'), limit: z.number().int().min(1).max(100).default(10) }),
      annotations: READ,
    },
    async args => {
      const app = await findApp(api, args.app);
      const [builds, uploads] = await Promise.all([
        api.list(
          '/v1/builds',
          { 'filter[app]': app.id, 'filter[preReleaseVersion.platform]': args.platform, sort: '-uploadedDate', include: 'preReleaseVersion,betaGroups' },
          args.limit,
        ),
        api.list(`/v1/apps/${app.id}/buildUploads`, { sort: '-uploadedDate' }, 10),
      ]);
      const included = (ref: Ref) => builds.included.find(r => r.type === ref.type && r.id === ref.id)?.attributes;
      return result({
        app: app.name,
        builds: builds.data.map(b => {
          const version = b.relationships?.preReleaseVersion?.data as Ref | undefined;
          const groups = (b.relationships?.betaGroups?.data ?? []) as Ref[];
          return {
            build: b.attributes.version,
            version: version && included(version)?.version,
            platform: version && included(version)?.platform,
            state: b.attributes.processingState,
            uploaded: b.attributes.uploadedDate,
            expired: b.attributes.expired,
            encryptionAnswered: b.attributes.usesNonExemptEncryption !== null && b.attributes.usesNonExemptEncryption !== undefined,
            groups: groups.map(g => included(g)?.name),
          };
        }),
        unfinishedUploads: uploads.data
          .filter(u => u.attributes.state?.state !== 'COMPLETE')
          .map(u => ({
            build: u.attributes.cfBundleVersion,
            version: u.attributes.cfBundleShortVersionString,
            state: u.attributes.state?.state,
            errors: u.attributes.state?.errors,
          })),
      });
    },
  );

  server.registerTool(
    'upload_build',
    {
      description:
        'Upload a finished .ipa file. The app, version and build number are read from the file. ' +
        'Apple then processes it for a few minutes; check with list_builds.',
      inputSchema: z.object({ file_path: z.string().describe('Full path of the .ipa file on this computer') }),
      annotations: DRAFT,
    },
    async ({ file_path }, ctx) => {
      const ipa = await readIpa(file_path);
      const app = (await listApps(api)).find(a => a.bundleId === ipa.bundleId);
      if (!app) throw new Error(`No app on the team has the bundle ID ${ipa.bundleId}. Create the app in App Store Connect first.`);

      const upload = await api.post('/v1/buildUploads', {
        type: 'buildUploads',
        attributes: { cfBundleShortVersionString: ipa.version, cfBundleVersion: ipa.buildNumber, platform: ipa.platform },
        relationships: { app: { data: { type: 'apps', id: app.id } } },
      });
      let allSent = false;
      try {
        const file = await api.post('/v1/buildUploadFiles', {
          type: 'buildUploadFiles',
          attributes: { assetType: 'ASSET', fileName: basename(file_path), fileSize: ipa.size, uti: 'com.apple.ipa' },
          relationships: { buildUpload: { data: { type: 'buildUploads', id: upload.data.id } } },
        });
        await api.upload(file_path, file.data.attributes.uploadOperations as UploadOperation[], progress(ctx));
        allSent = true;
        await api.patch(`/v1/buildUploadFiles/${file.data.id}`, { type: 'buildUploadFiles', id: file.data.id, attributes: { uploaded: true } });
      } catch (error) {
        // If the last step got no answer, Apple may have the whole build, so it must not be removed.
        if (allSent && !(error instanceof ApiError)) {
          throw new Error(`The file was sent, but Apple's answer to the last step was lost. Check list_builds in a few minutes before uploading again.`);
        }
        // Clears the half-finished upload so the same build number can be tried again.
        await api.delete(`/v1/buildUploads/${upload.data.id}`).catch(() => {});
        throw new Error(`${message(error)} The build was not uploaded. You can also upload it with Apple's Transporter app.`);
      }
      return result({ uploaded: true, app: app.name, version: ipa.version, build: ipa.buildNumber, platform: ipa.platform, next: 'Apple is processing the build. Check list_builds in a few minutes.' });
    },
  );

  server.registerTool(
    'list_testflight_groups',
    { description: "List an app's TestFlight tester groups.", inputSchema: z.object({ app: appArg }), annotations: READ },
    async args => {
      const app = await findApp(api, args.app);
      const { data } = await api.list(`/v1/apps/${app.id}/betaGroups`);
      return result(
        data.map(({ attributes: a }) => ({
          name: a.name,
          testers: a.isInternalGroup ? 'internal' : 'external',
          getsEveryBuild: a.hasAccessToAllBuilds ?? false,
          publicLink: a.publicLinkEnabled ? a.publicLink : undefined,
        })),
      );
    },
  );

  server.registerTool(
    'add_build_to_group',
    {
      description:
        'Give a TestFlight group access to a build. Internal groups get it at once. For external groups the person is asked on a form, ' +
        "and the build is sent to Apple's beta review if it hasn't been yet.",
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        build: z.string().describe('Build number'),
        version: z.string().optional().describe('Version number, needed only if several versions share the build number'),
        group: z.string().describe('Group name'),
        what_to_test: z.string().max(4000).optional().describe('Notes for testers'),
        locale: z.string().optional().describe("Language of what_to_test. Default: the app's primary language"),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const build = await findBuild(api, app, args.platform, args.build, args.version);
      const groups = (await api.list(`/v1/apps/${app.id}/betaGroups`)).data;
      const group = groups.find(g => g.attributes.name.toLowerCase() === args.group.trim().toLowerCase());
      if (!group) throw new Error(`${app.name} has no group "${args.group}". Groups: ${groups.map(g => g.attributes.name).join(', ') || 'none'}.`);

      const external = !group.attributes.isInternalGroup;
      const locale = args.locale ?? app.primaryLocale;
      const current = (await api.list('/v1/betaGroups', { 'filter[builds]': build.id })).data;
      const outsidersHaveIt = current.some(g => g.attributes.isInternalGroup === false);
      const needsReview = external && !(await api.list('/v1/betaAppReviewSubmissions', { 'filter[build]': build.id })).data.length;
      // Apple gives these internal groups every build by itself and refuses to have one added.
      const automatic = !external && Boolean(group.attributes.hasAccessToAllBuilds);

      // Tester notes belong to the build, so outside testers who already have it would see them change.
      if (external || (args.what_to_test && outsidersHaveIt)) {
        const { stop } = await confirm(server, ctx, {
          lines: [
            `App: ${app.name} (${app.bundleId}).`,
            external
              ? `Change: give build ${args.build} to the TestFlight group "${group.attributes.name}"${needsReview ? " and send it to Apple's beta review" : ''}.`
              : `Change: new tester notes for build ${args.build}, which outside testers already have.`,
            ...(args.what_to_test ? [`Notes for testers (${locale}): ${quote(args.what_to_test, 2000)}.`] : []),
            'Who sees it: testers outside your team.',
          ],
          exact: [build.id, group.id, needsReview, locale, args.what_to_test],
        });
        if (stop) return stop;
      }

      if (args.what_to_test) await setTesterNotes(build.id, locale, args.what_to_test);
      if (!automatic) await api.post(`/v1/betaGroups/${group.id}/relationships/builds`, [{ type: 'builds', id: build.id }]);
      const done = {
        app: app.name,
        build: args.build,
        group: group.attributes.name,
        testers: external ? 'external' : 'internal',
        ...(automatic ? { note: 'This group gets every build automatically, so there was nothing to add.' } : {}),
      };
      if (!needsReview) return result(done);
      try {
        await api.post('/v1/betaAppReviewSubmissions', {
          type: 'betaAppReviewSubmissions',
          relationships: { build: { data: { type: 'builds', id: build.id } } },
        });
      } catch (error) {
        return result({ ...done, betaReview: `The group has the build, but sending it to beta review failed: ${message(error)}` }, true);
      }
      return result({ ...done, betaReview: 'sent' });
    },
  );

  async function setTesterNotes(buildId: string, locale: string, whatsNew: string): Promise<void> {
    const { data } = await api.list(`/v1/builds/${buildId}/betaBuildLocalizations`);
    const existing = data.find(l => l.attributes.locale === locale);
    if (existing) {
      await api.patch(`/v1/betaBuildLocalizations/${existing.id}`, { type: 'betaBuildLocalizations', id: existing.id, attributes: { whatsNew } });
    } else {
      await api.post('/v1/betaBuildLocalizations', {
        type: 'betaBuildLocalizations',
        attributes: { locale, whatsNew },
        relationships: { build: { data: { type: 'builds', id: buildId } } },
      });
    }
  }
}
