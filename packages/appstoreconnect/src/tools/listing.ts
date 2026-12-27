import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import { z } from 'zod';
import type { Resource, UploadOperation } from '../client.ts';
import { confirm, showChange } from '../../../shared/confirm.ts';
import { appArg, findApp, findVersion, platformArg, type App, type Version } from '../lookup.ts';
import { message, PUBLIC, DRAFT, READ, result, type Deps } from '../tool.ts';

const versionArg = z.string().default('draft').describe('"draft", "live" or a version number');
const localeArg = z.string().describe('App Store language code, for example en-US, vi or ja');

/** Tool field → Apple's attribute, its length limit, and whether it belongs to the version or to the app. */
const FIELDS = {
  name: { attribute: 'name', max: 30, on: 'app' },
  subtitle: { attribute: 'subtitle', max: 30, on: 'app' },
  description: { attribute: 'description', max: 4000, on: 'version' },
  keywords: { attribute: 'keywords', max: 100, on: 'version' },
  promotional_text: { attribute: 'promotionalText', max: 170, on: 'version' },
  whats_new: { attribute: 'whatsNew', max: 4000, on: 'version' },
  support_url: { attribute: 'supportUrl', max: 255, on: 'version' },
  marketing_url: { attribute: 'marketingUrl', max: 255, on: 'version' },
} as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

const DISPLAY_TYPES = [
  'APP_IPHONE_67', 'APP_IPHONE_61', 'APP_IPHONE_65', 'APP_IPHONE_58', 'APP_IPHONE_55', 'APP_IPHONE_47', 'APP_IPHONE_40', 'APP_IPHONE_35',
  'APP_IPAD_PRO_3GEN_129', 'APP_IPAD_PRO_3GEN_11', 'APP_IPAD_PRO_129', 'APP_IPAD_105', 'APP_IPAD_97',
  'APP_DESKTOP', 'APP_WATCH_ULTRA', 'APP_WATCH_SERIES_10', 'APP_WATCH_SERIES_7', 'APP_WATCH_SERIES_4', 'APP_WATCH_SERIES_3',
  'APP_APPLE_TV', 'APP_APPLE_VISION_PRO',
] as const;
const displayTypeArg = z.enum(DISPLAY_TYPES).describe('Device size. APP_IPHONE_67 is the largest iPhone size, APP_IPAD_PRO_3GEN_129 the 13-inch iPad');

interface Locale {
  locale: string;
  versionText?: Resource;
  appText?: Resource;
}

export function registerListing({ server, api }: Deps): void {
  server.registerTool(
    'get_listing',
    {
      description: 'Read the store listing of a version: texts per language, and how many screenshots each device size has.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        version: z.string().optional().describe('"draft", "live" or a version number. Default: the draft if there is one, else the live version'),
        locales: z.array(localeArg).optional().describe('Languages to read in full. Default: the primary language, with the others named only'),
        screenshots: z.boolean().default(false).describe('Also list screenshots, with their IDs'),
      }),
      annotations: READ,
    },
    async args => {
      const app = await findApp(api, args.app);
      const version = args.version
        ? await findVersion(api, app, args.platform, args.version)
        : await findVersion(api, app, args.platform, 'draft').catch(() => findVersion(api, app, args.platform, 'live'));
      const { locales } = await readLocales(app, version);
      const wanted = args.locales ?? [app.primaryLocale];
      const listings = [];
      for (const l of locales.filter(l => wanted.includes(l.locale))) {
        listings.push({
          locale: l.locale,
          ...Object.fromEntries(FIELD_NAMES.map(f => [f, currentText(l, f) ?? null])),
          ...(args.screenshots && l.versionText ? { screenshots: await readScreenshots(l.versionText.id) } : {}),
        });
      }
      const missing = wanted.filter(w => !locales.some(l => l.locale === w));
      return result({
        app: app.name,
        version: version.number,
        state: version.state,
        primaryLocale: app.primaryLocale,
        allLocales: locales.map(l => l.locale),
        ...(missing.length ? { notInThisListing: missing } : {}),
        listings,
      });
    },
  );

  server.registerTool(
    'update_listing',
    {
      description:
        'Change listing texts in one or more languages. Adds a language if it is new. On the draft version this is saved at once and only the team sees it. ' +
        'On the live version only promotional_text can change, and the person is asked on a form first.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        version: versionArg,
        changes: z
          .array(z.strictObject({ locale: localeArg, ...(Object.fromEntries(FIELD_NAMES.map(f => [f, z.string().optional()])) as Record<Field, z.ZodOptional<z.ZodString>>) }))
          .min(1)
          .describe('One entry per language, with only the fields to change'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      checkLengths(args.changes);
      const app = await findApp(api, args.app);
      const version = await findVersion(api, app, args.platform, args.version);
      const fieldsOf = (change: (typeof args.changes)[number]) => FIELD_NAMES.filter(f => change[f] !== undefined);
      if (version.isLive && args.changes.some(c => fieldsOf(c).some(f => f !== 'promotional_text'))) {
        throw new Error('Only promotional_text can change on the live version. Create a new version for the rest.');
      }
      const { locales, appInfo } = await readLocales(app, version);
      if (!appInfo.editable && args.changes.some(c => fieldsOf(c).some(f => FIELDS[f].on === 'app'))) {
        throw new Error('The name and subtitle can only change while the app has a draft version. Create one first.');
      }

      if (!version.isDraft) {
        const count = args.changes.reduce((n, c) => n + fieldsOf(c).length, 0);
        const room = Math.max(40, Math.floor(1500 / count));
        const { stop } = await confirm(server, ctx, {
          lines: [
            `App: ${app.name} (${app.bundleId}), version ${version.number} for ${version.platform}.`,
            ...args.changes.flatMap(c =>
              fieldsOf(c).map(f => `${c.locale} ${f}: ${showChange(currentText(locales.find(l => l.locale === c.locale), f), c[f]!, room)}.`),
            ),
            version.isLive ? 'Who sees it: everyone on the App Store, without a new review.' : `Who sees it: this version is no longer a draft (${version.state}).`,
          ],
          exact: [version.id, args.changes],
        });
        if (stop) return stop;
      }

      // One language failing must not hide that others were saved.
      const saved: string[] = [];
      const failed: { locale: string; error: string }[] = [];
      for (const change of args.changes) {
        try {
          await saveLocale(version, appInfo.id, locales.find(l => l.locale === change.locale), change.locale, pick(change, 'version'), pick(change, 'app'));
          saved.push(change.locale);
        } catch (error) {
          failed.push({ locale: change.locale, error: message(error) });
        }
      }
      return result({ app: app.name, version: version.number, saved, ...(failed.length ? { failed } : {}) }, failed.length > 0);
    },
  );

  server.registerTool(
    'upload_screenshots',
    {
      description: 'Add screenshots to the draft version, after the ones already there. Apple allows 10 per language and device size.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        locale: localeArg,
        display_type: displayTypeArg,
        files: z.array(z.string()).min(1).max(10).describe('Full paths of .png or .jpg files on this computer, in the order to show them'),
      }),
      annotations: DRAFT,
    },
    async args => {
      const app = await findApp(api, args.app);
      const version = await findVersion(api, app, args.platform);
      const texts = await findVersionText(app, version, args.locale);
      const sets = await api.list(`/v1/appStoreVersionLocalizations/${texts.id}/appScreenshotSets`, { 'filter[screenshotDisplayType]': args.display_type });
      const setId =
        sets.data[0]?.id ??
        (
          await api.post('/v1/appScreenshotSets', {
            type: 'appScreenshotSets',
            attributes: { screenshotDisplayType: args.display_type },
            relationships: { appStoreVersionLocalization: { data: { type: 'appStoreVersionLocalizations', id: texts.id } } },
          })
        ).data.id;
      const existing = (await api.list(`/v1/appScreenshotSets/${setId}/appScreenshots`)).data.length;
      if (existing + args.files.length > 10) throw new Error(`There are already ${existing} screenshots here, and Apple allows 10. Delete some first.`);

      const uploaded: unknown[] = [];
      for (const file of args.files) {
        try {
          uploaded.push(await uploadScreenshot(setId, file));
        } catch (error) {
          return result({ app: app.name, uploaded, failed: file, error: message(error), notTried: args.files.slice(args.files.indexOf(file) + 1) }, true);
        }
      }
      return result({ app: app.name, version: version.number, locale: args.locale, displayType: args.display_type, uploaded });
    },
  );

  server.registerTool(
    'delete_screenshots',
    {
      description: 'Delete screenshots from the draft version. The person is asked on a form first. Get the IDs from get_listing with screenshots: true.',
      inputSchema: z.object({
        app: appArg,
        platform: platformArg,
        locale: localeArg,
        display_type: displayTypeArg,
        ids: z.array(z.string()).optional().describe('Screenshots to delete. Default: all of them for this language and size'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      const version = await findVersion(api, app, args.platform);
      const texts = await findVersionText(app, version, args.locale);
      const shots = (await readScreenshots(texts.id)).find(s => s.displayType === args.display_type)?.screenshots ?? [];
      const doomed = args.ids ? shots.filter(s => args.ids!.includes(s.id)) : shots;
      if (!doomed.length || (args.ids && doomed.length !== new Set(args.ids).size)) {
        throw new Error(`Those screenshots are not in ${args.locale} ${args.display_type}. There are: ${shots.map(s => `${s.id} (${s.file})`).join(', ') || 'none'}.`);
      }
      const { stop } = await confirm(server, ctx, {
        lines: [
          `App: ${app.name} (${app.bundleId}), version ${version.number} for ${version.platform}.`,
          `Change: delete ${doomed.length} of ${shots.length} screenshots for ${args.locale}, ${args.display_type}: ${doomed.map(s => s.file).join(', ')}.`,
          "Who sees it: only your team, because this version is a draft. Deleted files can't be brought back from App Store Connect.",
        ],
        exact: doomed.map(s => s.id),
      });
      if (stop) return stop;
      const deleted: string[] = [];
      for (const shot of doomed) {
        try {
          await api.delete(`/v1/appScreenshots/${shot.id}`);
          deleted.push(shot.file);
        } catch (error) {
          return result({ app: app.name, deleted, failed: shot.file, error: message(error) }, true);
        }
      }
      return result({ app: app.name, deleted });
    },
  );

  async function readLocales(app: App, version: Version): Promise<{ locales: Locale[]; appInfo: { id: string; editable: boolean } }> {
    const [infos, texts] = await Promise.all([
      api.list(`/v1/apps/${app.id}/appInfos`),
      api.list(`/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`),
    ]);
    // An app has one set of names for the store and, next to a draft version, a second one being edited.
    const live = infos.data.find(i => i.attributes.state === 'READY_FOR_DISTRIBUTION');
    const editable = infos.data.find(i => ['PREPARE_FOR_SUBMISSION', 'DEVELOPER_REJECTED', 'REJECTED'].includes(i.attributes.state));
    const info = (version.isLive ? live : editable) ?? editable ?? infos.data[0];
    if (!info) throw new Error(`Apple returned no app information for ${app.name}.`);
    const names = (await api.list(`/v1/appInfos/${info.id}/appInfoLocalizations`)).data;

    const byLocale = new Map<string, Locale>();
    const entry = (locale: string) => byLocale.get(locale) ?? byLocale.set(locale, { locale }).get(locale)!;
    for (const t of texts.data) entry(t.attributes.locale).versionText = t;
    for (const n of names) entry(n.attributes.locale).appText = n;
    return { locales: [...byLocale.values()], appInfo: { id: info.id, editable: info === editable } };
  }

  async function saveLocale(version: Version, appInfoId: string, current: Locale | undefined, locale: string, versionText: object, appText: object): Promise<void> {
    if (Object.keys(versionText).length) {
      if (current?.versionText) {
        const { id } = current.versionText;
        await api.patch(`/v1/appStoreVersionLocalizations/${id}`, { type: 'appStoreVersionLocalizations', id, attributes: versionText });
      } else {
        await api.post('/v1/appStoreVersionLocalizations', {
          type: 'appStoreVersionLocalizations',
          attributes: { locale, ...versionText },
          relationships: { appStoreVersion: { data: { type: 'appStoreVersions', id: version.id } } },
        });
      }
    }
    if (Object.keys(appText).length) {
      // Adding a language to the version can add it to the app too, so look again before creating it.
      const existing = current?.appText ?? (await api.list(`/v1/appInfos/${appInfoId}/appInfoLocalizations`, { 'filter[locale]': locale })).data[0];
      if (existing) {
        await api.patch(`/v1/appInfoLocalizations/${existing.id}`, { type: 'appInfoLocalizations', id: existing.id, attributes: appText });
      } else {
        await api.post('/v1/appInfoLocalizations', {
          type: 'appInfoLocalizations',
          attributes: { locale, ...appText },
          relationships: { appInfo: { data: { type: 'appInfos', id: appInfoId } } },
        });
      }
    }
  }

  async function findVersionText(app: App, version: Version, locale: string): Promise<Resource> {
    const { data } = await api.list(`/v1/appStoreVersions/${version.id}/appStoreVersionLocalizations`);
    const found = data.find(l => l.attributes.locale === locale);
    if (!found) throw new Error(`Version ${version.number} of ${app.name} has no ${locale} listing yet. Add it with update_listing first.`);
    return found;
  }

  async function readScreenshots(versionTextId: string) {
    const sets = await api.list(`/v1/appStoreVersionLocalizations/${versionTextId}/appScreenshotSets`);
    return Promise.all(
      sets.data.map(async set => ({
        displayType: set.attributes.screenshotDisplayType as string,
        screenshots: (await api.list(`/v1/appScreenshotSets/${set.id}/appScreenshots`)).data.map(s => ({
          id: s.id,
          file: s.attributes.fileName as string,
          state: s.attributes.assetDeliveryState?.state as string | undefined,
        })),
      })),
    );
  }

  async function uploadScreenshot(setId: string, path: string) {
    const { size } = await stat(path);
    const { data } = await api.post('/v1/appScreenshots', {
      type: 'appScreenshots',
      attributes: { fileName: basename(path), fileSize: size },
      relationships: { appScreenshotSet: { data: { type: 'appScreenshotSets', id: setId } } },
    });
    await api.upload(path, data.attributes.uploadOperations as UploadOperation[]);
    await api.patch(`/v1/appScreenshots/${data.id}`, { type: 'appScreenshots', id: data.id, attributes: { uploaded: true, sourceFileChecksum: await md5(path) } });

    // Apple checks the size and format after the upload, usually within seconds.
    let state = 'UPLOAD_COMPLETE';
    for (let i = 0; i < 10 && state === 'UPLOAD_COMPLETE'; i++) {
      if (i) await new Promise(resolve => setTimeout(resolve, 1500));
      const delivery = (await api.get(`/v1/appScreenshots/${data.id}`)).data.attributes.assetDeliveryState;
      state = delivery?.state ?? state;
      if (state === 'FAILED') {
        const reasons = (delivery.errors ?? []).map((e: { code: string; description?: string }) => e.description ?? e.code).join(' ');
        throw new Error(`Apple refused the image: ${reasons} It is still listed as ${data.id}; delete it with delete_screenshots.`);
      }
    }
    return { id: data.id, file: basename(path), state };
  }
}

function currentText(locale: Locale | undefined, field: Field): string | undefined {
  const { on, attribute } = FIELDS[field];
  return (on === 'app' ? locale?.appText : locale?.versionText)?.attributes[attribute] ?? undefined;
}

function pick(change: Partial<Record<Field, string>>, on: 'app' | 'version'): Record<string, string> {
  return Object.fromEntries(FIELD_NAMES.filter(f => FIELDS[f].on === on && change[f] !== undefined).map(f => [FIELDS[f].attribute, change[f]!]));
}

function checkLengths(changes: ({ locale: string } & Partial<Record<Field, string>>)[]): void {
  const seen = new Set<string>();
  const problems: string[] = [];
  for (const change of changes) {
    if (seen.has(change.locale)) problems.push(`${change.locale} is given twice`);
    seen.add(change.locale);
    const given = FIELD_NAMES.filter(f => change[f] !== undefined);
    if (!given.length) problems.push(`${change.locale} has nothing to change`);
    for (const f of given) {
      const length = [...change[f]!].length;
      if (length > FIELDS[f].max) problems.push(`${change.locale} ${f} has ${length} characters, and the limit is ${FIELDS[f].max}`);
    }
  }
  if (problems.length) throw new Error(`Nothing was changed: ${problems.join('; ')}.`);
}

async function md5(path: string): Promise<string> {
  const hash = createHash('md5');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
