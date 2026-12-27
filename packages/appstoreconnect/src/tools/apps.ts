import { z } from 'zod';
import type { Query } from '../client.ts';
import { appArg, findApp, listApps, listVersions } from '../lookup.ts';
import { READ, result, type Deps } from '../tool.ts';

export function registerApps({ server, api }: Deps): void {
  server.registerTool(
    'list_apps',
    { description: 'List every app on the team.', inputSchema: z.object({}), annotations: READ },
    async () => result(await listApps(api)),
  );

  server.registerTool(
    'get_app_status',
    {
      description: "Show an app's live version, drafts, versions in review, phased releases and review submissions, on every platform.",
      inputSchema: z.object({ app: appArg }),
      annotations: READ,
    },
    async args => {
      const app = await findApp(api, args.app);
      const [versions, submissions] = await Promise.all([
        listVersions(api, app),
        api.list('/v1/reviewSubmissions', { 'filter[app]': app.id }, 10),
      ]);
      return result({
        app,
        versions: versions.filter(v => v.state !== 'REPLACED_WITH_NEW_VERSION').map(({ isDraft: _d, isLive: _l, ...v }) => v),
        reviewSubmissions: submissions.data
          .filter(s => s.attributes.state !== 'COMPLETE')
          .map(s => ({ id: s.id, state: s.attributes.state, platform: s.attributes.platform, submitted: s.attributes.submittedDate })),
      });
    },
  );

  server.registerTool(
    'read_api',
    {
      description:
        'Read anything else from the App Store Connect API with a GET request, for example "/v1/apps/123/betaGroups". ' +
        'It can only read. Prefer the other tools where one fits.',
      inputSchema: z.object({
        path: z.string().regex(/^\/v\d+\/[A-Za-z0-9/_-]+$/, 'Give a path such as /v1/apps, without a host or a query'),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('For example {"limit": 10, "filter[platform]": "IOS"}'),
      }),
      annotations: READ,
    },
    async ({ path, query }) => result(await api.get(path, query as Query)),
  );
}
