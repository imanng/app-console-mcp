import { z } from 'zod';
import type { AppStoreConnect, Ref, Resource } from './client.ts';

export interface App {
  id: string;
  name: string;
  bundleId: string;
  primaryLocale: string;
}

export const appArg = z.string().min(1).describe('App name, bundle ID or Apple ID');
export const platformArg = z.enum(['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS']).default('IOS');

/** States in which a version is still a draft that only the team can see. */
const DRAFT_STATES = new Set(['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED', 'METADATA_REJECTED', 'INVALID_BINARY']);
const LIVE_STATE = 'READY_FOR_DISTRIBUTION';

export async function listApps(api: AppStoreConnect): Promise<App[]> {
  const { data } = await api.list('/v1/apps', { 'fields[apps]': 'name,bundleId,primaryLocale' }, 1000);
  return data.map(({ id, attributes: a }) => ({ id, name: a.name, bundleId: a.bundleId, primaryLocale: a.primaryLocale }));
}

export async function findApp(api: AppStoreConnect, wanted: string): Promise<App> {
  const apps = await listApps(api);
  const text = wanted.trim().toLowerCase();
  const exact = apps.filter(a => [a.id, a.bundleId.toLowerCase(), a.name.toLowerCase()].includes(text));
  const matches = exact.length ? exact : apps.filter(a => a.name.toLowerCase().includes(text));
  if (matches.length === 1) return matches[0]!;
  const names = (matches.length ? matches : apps).map(a => `${a.name} (${a.bundleId})`).join(', ');
  throw new Error(matches.length ? `"${wanted}" matches several apps: ${names}.` : `No app matches "${wanted}". Apps: ${names || 'none'}.`);
}

export interface Version {
  id: string;
  number: string;
  platform: string;
  state: string;
  isDraft: boolean;
  isLive: boolean;
  releaseType: string;
  releaseDate?: string;
  build?: { id: string; number: string };
  phasedRelease?: { id: string; state: string; day?: number };
}

export async function listVersions(api: AppStoreConnect, app: App, platform?: string): Promise<Version[]> {
  const { data, included } = await api.list(
    `/v1/apps/${app.id}/appStoreVersions`,
    { 'filter[platform]': platform, include: 'build,appStoreVersionPhasedRelease' },
    50,
  );
  const related = (version: Resource, name: string) => {
    const ref = version.relationships?.[name]?.data as Ref | null | undefined;
    return ref ? included.find(r => r.type === ref.type && r.id === ref.id) : undefined;
  };
  return data.map(v => {
    const build = related(v, 'build');
    const phased = related(v, 'appStoreVersionPhasedRelease');
    const state: string = v.attributes.appVersionState;
    return {
      id: v.id,
      number: v.attributes.versionString,
      platform: v.attributes.platform,
      state,
      isDraft: DRAFT_STATES.has(state),
      isLive: state === LIVE_STATE,
      releaseType: v.attributes.releaseType,
      releaseDate: v.attributes.earliestReleaseDate ?? undefined,
      build: build && { id: build.id, number: build.attributes.version },
      phasedRelease: phased && { id: phased.id, state: phased.attributes.phasedReleaseState, day: phased.attributes.currentDayNumber ?? undefined },
    };
  });
}

/** Finds the version to work on: the draft by default, "live" for the one in the store, or an exact number. */
export async function findVersion(api: AppStoreConnect, app: App, platform: string, wanted = 'draft'): Promise<Version> {
  const versions = await listVersions(api, app, platform);
  const found = versions.find(v => (wanted === 'draft' ? v.isDraft : wanted === 'live' ? v.isLive : v.number === wanted));
  if (found) return found;
  const known = versions.slice(0, 5).map(v => `${v.number} (${v.state})`).join(', ') || 'none';
  throw new Error(`${app.name} has no ${wanted === 'draft' ? 'draft version' : `version "${wanted}"`} for ${platform}. Versions: ${known}.`);
}

export async function findBuild(api: AppStoreConnect, app: App, platform: string, number: string, version?: string): Promise<Resource> {
  const { data } = await api.list(
    '/v1/builds',
    {
      'filter[app]': app.id,
      'filter[version]': number,
      'filter[preReleaseVersion.platform]': platform,
      'filter[preReleaseVersion.version]': version,
      include: 'betaGroups,betaAppReviewSubmission',
      sort: '-uploadedDate',
    },
    2,
  );
  if (data.length > 1) throw new Error(`${app.name} has several builds numbered ${number}. Give the version as well.`);
  const build = data[0];
  if (!build) throw new Error(`${app.name} has no build ${number}${version ? ` for version ${version}` : ''}. Use list_builds to see them.`);
  if (build.attributes.processingState !== 'VALID') throw new Error(`Build ${number} can't be used yet: Apple reports ${build.attributes.processingState}.`);
  return build;
}
