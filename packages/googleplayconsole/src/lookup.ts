import { z } from 'zod';
import type { GooglePlay } from './client.ts';

export interface App {
  packageName: string;
  name: string;
}

export interface Release {
  name?: string;
  versionCodes?: string[];
  status: 'draft' | 'inProgress' | 'halted' | 'completed';
  userFraction?: number;
  releaseNotes?: { language: string; text: string }[];
  countryTargeting?: unknown;
  inAppUpdatePriority?: number;
}

export interface Track {
  track: string;
  releases?: Release[];
}

const PACKAGE_NAME = /^[A-Za-z]\w*(\.[A-Za-z]\w*)+$/;

export const appArg = z.string().min(1).describe('App name or package name');
export const languageArg = z
  .string()
  .regex(/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/, 'Give a language code such as en-US or vi')
  .describe('Language code, for example en-US');

/** Encodes one part of a path. Google writes track names and review IDs with colons. */
export const segment = (text: string) => encodeURIComponent(text).replace(/%3A/g, ':');

export const appPath = (packageName: string) => `/androidpublisher/v3/applications/${segment(packageName)}`;

/** Every app the service account can see. Needs the Play Developer Reporting API. */
export async function listApps(api: GooglePlay): Promise<App[]> {
  const apps: App[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.get<{ apps?: { packageName: string; displayName?: string }[]; nextPageToken?: string }>('/v1beta1/apps:search', {
      pageSize: 1000,
      pageToken,
    });
    apps.push(...(page.apps ?? []).map(a => ({ packageName: a.packageName, name: a.displayName ?? a.packageName })));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return apps;
}

export async function findApp(api: GooglePlay, wanted: string): Promise<App> {
  const text = wanted.trim();
  const lower = text.toLowerCase();
  let apps: App[];
  try {
    apps = await listApps(api);
  } catch (error) {
    // Without the Reporting API, package names still work.
    if (PACKAGE_NAME.test(text)) return { packageName: text, name: text };
    throw new Error(`Apps can't be looked up by name: ${error instanceof Error ? error.message : error} Give the package name instead.`);
  }
  const exact = apps.filter(a => a.packageName === text || a.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!;
  if (!exact.length && PACKAGE_NAME.test(text)) return { packageName: text, name: text };
  const matches = exact.length ? exact : apps.filter(a => a.name.toLowerCase().includes(lower));
  if (matches.length === 1) return matches[0]!;
  const names = (matches.length ? matches : apps).map(a => `${a.name} (${a.packageName})`).join(', ');
  throw new Error(matches.length ? `"${wanted}" matches several apps: ${names}.` : `No app matches "${wanted}". Apps: ${names || 'none'}.`);
}

export async function listTracks(api: GooglePlay, editPath: string): Promise<Track[]> {
  return (await api.get<{ tracks?: Track[] }>(`${editPath}/tracks`)).tracks ?? [];
}

/** Google's docs call the internal testing track "qa", while "internal" is also in use. */
export const INTERNAL_NAMES = ['qa', 'internal'];

/** The internal testing track, or nothing when the app's tracks don't settle which it is. */
export function internalTrack(tracks: Track[]): string | undefined {
  const found = tracks.map(t => t.track).filter(name => INTERNAL_NAMES.includes(name));
  return found.length === 1 ? found[0] : undefined;
}

/** Who gets a release on this track, in words for a form. */
export function audience(track: string): string {
  const [form, name] = track.includes(':') ? track.split(':', 2) : [undefined, track];
  const on = form ? ` on ${form}` : '';
  if (name === 'production') return `production${on}: everyone on Google Play`;
  if (name === 'beta') return `open testing${on} (beta): anyone who chooses to join`;
  if (name === 'alpha') return `closed testing${on} (alpha): your invited testers`;
  if (INTERNAL_NAMES.includes(name!)) return `internal testing${on} (${track}): your internal testers`;
  return `the testing track "${track}": its testers`;
}

export function describeRelease(release: Release): string {
  const codes = `version code ${release.versionCodes?.join(', ') || '(none)'}`;
  const percent = release.userFraction ? `${Number((release.userFraction * 100).toFixed(4))}% of users` : '';
  const state =
    release.status === 'completed' ? 'fully released'
    : release.status === 'inProgress' ? `rolling out to ${percent}`
    : release.status === 'halted' ? `halted at ${percent}`
    : 'a draft';
  return `${codes}, ${state}`;
}
