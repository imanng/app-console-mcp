import { z } from 'zod';
import type { Query } from '../client.ts';
import { listApps } from '../lookup.ts';
import { READ, result, type Deps } from '../tool.ts';

export function registerApps({ server, api }: Deps): void {
  server.registerTool(
    'list_apps',
    { description: 'List every app the service account can see.', inputSchema: z.object({}), annotations: READ },
    async () => result(await listApps(api)),
  );

  server.registerTool(
    'read_api',
    {
      description:
        'Read anything else with a GET request, from the Android Publisher API ("/androidpublisher/v3/…") or the Play Developer Reporting API ("/v1beta1/…"). ' +
        'It can only read. Prefer the other tools where one fits.',
      inputSchema: z.object({
        path: z
          .string()
          .regex(/^\/(androidpublisher\/v3|v1beta1|v1alpha1)\/[A-Za-z0-9._:/-]+$/, 'Give a path such as /androidpublisher/v3/applications/com.example.app/reviews, without a host or a query')
          .refine(path => !path.split('/').includes('..'), 'The path may not contain ".."'),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('For example {"maxResults": 10}'),
      }),
      annotations: READ,
    },
    async ({ path, query }) => result(await api.get(path, query as Query)),
  );
}
