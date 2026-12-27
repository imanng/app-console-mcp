import { McpServer } from '@modelcontextprotocol/server';
import { GoogleAds } from './ads.ts';
import { GooglePlay } from './client.ts';
import { loadAdsConfig, loadConfig, type AdsConfig, type Config } from './config.ts';
import { verifyRequestState } from '../../shared/confirm.ts';
import { registerApps } from './tools/apps.ts';
import { registerKeywords } from './tools/keywords.ts';
import { registerListing } from './tools/listing.ts';
import { registerReleases } from './tools/releases.ts';
import { registerReviews } from './tools/reviews.ts';

const INSTRUCTIONS = `Manages apps in Google Play Console.
Reading happens at once, and so does releasing to internal testing. Everything else that changes something first shows the person a form that only they can answer. If a tool says the person said no or the form was not answered, stop and tell them; don't look for another way.
Google has no saved drafts for listing text or images, so agree the text with the person in chat before calling update_listing.
A usual release: upload_bundle (upload_apk for an app that still publishes APKs) to internal testing, then promote_release to production with a rollout percentage, then update_rollout.
For keyword research, keyword_ideas reads Google web search volumes from Google Ads. They are not Google Play numbers, and the tool can't change anything in Google Ads.`;

export function createServer(load: () => Config = loadConfig, loadAds: () => AdsConfig = loadAdsConfig): McpServer {
  const server = new McpServer(
    { name: 'googleplayconsole', version: '0.0.1' },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS, requestState: { verify: verifyRequestState }, inputRequired: { roundTimeoutMs: 30 * 60_000 } },
  );
  const deps = { server, api: new GooglePlay(load), ads: new GoogleAds(loadAds) };
  registerApps(deps);
  registerReleases(deps);
  registerListing(deps);
  registerReviews(deps);
  registerKeywords(deps);
  return server;
}
