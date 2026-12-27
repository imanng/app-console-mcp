import { McpServer } from '@modelcontextprotocol/server';
import { GooglePlay } from './client.ts';
import { loadConfig, type Config } from './config.ts';
import { verifyRequestState } from '../../shared/confirm.ts';
import { registerApps } from './tools/apps.ts';
import { registerListing } from './tools/listing.ts';
import { registerReleases } from './tools/releases.ts';
import { registerReviews } from './tools/reviews.ts';

const INSTRUCTIONS = `Manages apps in Google Play Console.
Reading happens at once, and so does releasing to internal testing. Everything else that changes something first shows the person a form that only they can answer. If a tool says the person said no or the form was not answered, stop and tell them; don't look for another way.
Google has no saved drafts for listing text or images, so agree the text with the person in chat before calling update_listing.
A usual release: upload_bundle (upload_apk for an app that still publishes APKs) to internal testing, then promote_release to production with a rollout percentage, then update_rollout.`;

export function createServer(load: () => Config = loadConfig): McpServer {
  const server = new McpServer(
    { name: 'googleplayconsole', version: '0.1.0' },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS, requestState: { verify: verifyRequestState }, inputRequired: { roundTimeoutMs: 30 * 60_000 } },
  );
  const deps = { server, api: new GooglePlay(load) };
  registerApps(deps);
  registerReleases(deps);
  registerListing(deps);
  registerReviews(deps);
  return server;
}
