import { McpServer } from '@modelcontextprotocol/server';
import { AppleAds } from './ads.ts';
import { AppStoreConnect } from './client.ts';
import { loadAdsConfig, loadConfig, type AdsConfig, type Config } from './config.ts';
import { verifyRequestState } from '../../shared/confirm.ts';
import { registerApps } from './tools/apps.ts';
import { registerBuilds } from './tools/builds.ts';
import { registerKeywords } from './tools/keywords.ts';
import { registerListing } from './tools/listing.ts';
import { registerReviews } from './tools/reviews.ts';
import { registerVersions } from './tools/versions.ts';

const INSTRUCTIONS = `Manages apps in App Store Connect.
Reading and editing drafts happens at once. Anything the public can see, and anything that deletes, first shows the person a form that only they can answer. If a tool says the person said no or the form was not answered, stop and tell them; don't look for another way.
A usual release: upload_build, list_builds until the build is VALID, create_version, update_listing with whats_new, submit_for_review, and after approval release_version.
For keyword research, search_popularity and keyword_suggestions read Apple Ads data. They can't change anything there.`;

export function createServer(load: () => Config = loadConfig, loadAds: () => AdsConfig = loadAdsConfig): McpServer {
  const server = new McpServer(
    { name: 'appstoreconnect', version: '0.0.1' },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS, requestState: { verify: verifyRequestState }, inputRequired: { roundTimeoutMs: 30 * 60_000 } },
  );
  const deps = { server, api: new AppStoreConnect(load), ads: new AppleAds(loadAds) };
  registerApps(deps);
  registerBuilds(deps);
  registerVersions(deps);
  registerListing(deps);
  registerReviews(deps);
  registerKeywords(deps);
  return server;
}
