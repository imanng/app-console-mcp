import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { z } from 'zod';
import { ApiError } from '../client.ts';
import { confirm, showChange, quote } from '../../../shared/confirm.ts';
import { withEdit, type Edit } from '../edits.ts';
import { appArg, findApp, languageArg, segment, type App } from '../lookup.ts';
import { PUBLIC, progress, READ, result, type Deps } from '../tool.ts';

/** Our argument names, Google's field names, and Google's limits. */
const FIELDS = {
  title: { google: 'title', limit: 30 },
  short_description: { google: 'shortDescription', limit: 80 },
  full_description: { google: 'fullDescription', limit: 4000 },
  video: { google: 'video', limit: undefined },
} as const;
type Field = keyof typeof FIELDS;
const FIELD_NAMES = Object.keys(FIELDS) as Field[];

const SINGLE = ['icon', 'featureGraphic', 'tvBanner'];
const IMAGE_TYPES = ['phoneScreenshots', 'sevenInchScreenshots', 'tenInchScreenshots', 'tvScreenshots', 'wearScreenshots', ...SINGLE] as const;
const SCREENSHOT_LIMIT = 8;
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

const imageTypeArg = z.enum(IMAGE_TYPES as unknown as [string, ...string[]]).describe('Which images: screenshots for one device type, the icon or a graphic');

const AI = { 'Not made with AI': 'aiGeneratedStateNotAiGenerated', 'Made with AI': 'aiGeneratedStateAiGeneratedDeveloperAttested' } as const;

interface Listing {
  language: string;
  title?: string;
  shortDescription?: string;
  fullDescription?: string;
  video?: string;
}

interface Image {
  id: string;
  url?: string;
  sha256?: string;
  aiGeneratedState?: string;
}

async function readImage(path: string) {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`There is no file at ${path}.`);
  if (info.size > MAX_IMAGE_BYTES) throw new Error(`${path} is larger than the 15 MB Google allows.`);
  const bytes = await readFile(path);
  const type = bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) ? 'image/png' : bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : undefined;
  if (!type) throw new Error(`${path} is not a PNG or JPEG image.`);
  return { path, bytes, type, sha256: createHash('sha256').update(bytes).digest('hex') };
}

export function registerListing({ server, api }: Deps): void {
  const listings = async (edit: Edit) => (await api.get<{ listings?: Listing[] }>(`${edit.path}/listings`)).listings ?? [];
  const imagesPath = (edit: Edit, language: string, type: string) => `${edit.path}/listings/${segment(language)}/${type}`;
  const images = async (edit: Edit, language: string, type: string) => (await api.get<{ images?: Image[] }>(imagesPath(edit, language, type))).images ?? [];

  async function requireLanguage(edit: Edit, language: string): Promise<void> {
    const have = (await listings(edit)).map(l => l.language);
    if (!have.includes(language)) throw new Error(`The listing has no ${language} yet. Add it with update_listing first. It has: ${have.join(', ')}.`);
  }

  server.registerTool(
    'get_listing',
    {
      description: 'Show the store listing: texts in every language, or in the ones asked for, and images for the asked languages (by default the main one).',
      inputSchema: z.object({ app: appArg, languages: z.array(languageArg).optional() }),
      annotations: READ,
    },
    async args => {
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const [all, details] = await Promise.all([listings(edit), api.get<{ defaultLanguage?: string }>(`${edit.path}/details`)]);
        const texts = args.languages ? all.filter(l => args.languages!.includes(l.language)) : all;
        const withImages = args.languages ?? (details.defaultLanguage ? [details.defaultLanguage] : []);
        const shown: Record<string, Record<string, unknown>> = {};
        for (const language of withImages.filter(l => all.some(a => a.language === l))) {
          const found = await Promise.all(IMAGE_TYPES.map(async type => [type, await images(edit, language, type)] as const));
          shown[language] = Object.fromEntries(found.filter(([, list]) => list.length).map(([type, list]) => [type, list.map(i => ({ id: i.id, url: i.url, aiGeneratedState: i.aiGeneratedState }))]));
        }
        return result({
          app: app.name,
          mainLanguage: details.defaultLanguage,
          listings: texts.map(l => ({ language: l.language, ...Object.fromEntries(FIELD_NAMES.map(f => [f, l[FIELDS[f].google]])) })),
          notInThisListing: args.languages?.filter(l => !all.some(a => a.language === l)),
          images: shown,
        });
      });
    },
  );

  server.registerTool(
    'update_listing',
    {
      description:
        'Change listing texts in one or more languages, and add new languages. Google has no drafts, so this is public after its review: ' +
        'agree the text with the person first. They are asked on a form. All languages are saved together or not at all.',
      inputSchema: z.object({
        app: appArg,
        changes: z
          .array(z.strictObject({ language: languageArg, title: z.string().min(1).optional(), short_description: z.string().min(1).optional(), full_description: z.string().min(1).optional(), video: z.string().optional() }))
          .min(1)
          .describe('One entry per language, with only the fields to change. A new language needs title, short_description and full_description.'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const languages = args.changes.map(c => c.language);
      if (new Set(languages).size !== languages.length) throw new Error('Give each language once.');
      for (const change of args.changes) {
        for (const field of FIELD_NAMES) {
          const { limit } = FIELDS[field];
          const length = [...(change[field] ?? '')].length;
          if (limit && length > limit) throw new Error(`The ${change.language} ${field} is ${length} characters. Google allows ${limit}.`);
        }
      }
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const current = new Map((await listings(edit)).map(l => [l.language, l]));
        const planned = args.changes.map(change => {
          const before = current.get(change.language);
          const fields = FIELD_NAMES.filter(f => change[f] !== undefined && change[f] !== (before?.[FIELDS[f].google] ?? ''));
          if (!before && !(change.title && change.short_description && change.full_description)) {
            throw new Error(`${change.language} is a new language, so it needs title, short_description and full_description.`);
          }
          const values = Object.fromEntries(fields.map(f => [FIELDS[f].google, change[f]!]));
          return { language: change.language, before, fields, after: { language: change.language, ...values } as Listing, change };
        }).filter(p => p.fields.length);
        if (!planned.length) return result({ app: app.name, note: 'The listing already says this. Nothing was changed.' });

        const count = planned.reduce((n, p) => n + p.fields.length, 0);
        const room = Math.max(40, Math.floor(1500 / count));
        const asked = await confirm(server, ctx, {
          lines: [
            `${app.name} (${app.packageName}): change the store listing.`,
            ...planned.flatMap(p =>
              p.fields.map(f => `${p.language}${p.before ? '' : ' (new language)'} ${f.replace('_', ' ')}: ${showChange(p.before?.[FIELDS[f].google], p.change[f]!, room)}`),
            ),
            'Everyone on Google Play sees this once Google has reviewed it.',
          ],
          exact: { packageName: app.packageName, planned: planned.map(p => ({ before: p.before, after: p.after })) },
        });
        if (asked.stop) return asked.stop;

        for (const p of planned) {
          const path = `${edit.path}/listings/${segment(p.language)}`;
          await (p.before ? api.patch(path, p.after) : api.put(path, p.after));
        }
        await edit.commit();
        return result({ app: app.name, saved: planned.map(p => ({ language: p.language, fields: p.fields })) });
      });
    },
  );

  server.registerTool(
    'upload_images',
    {
      description:
        'Add or replace screenshots, the icon or a graphic for one language. The person is asked on a form first, and is asked there whether the images were made with AI. ' +
        'All images are saved together or not at all.',
      inputSchema: z.object({
        app: appArg,
        language: languageArg,
        image_type: imageTypeArg,
        files: z.array(z.string().min(1)).min(1).describe('Full paths to PNG or JPEG files, in the order they should appear'),
        mode: z.enum(['add', 'replace']).describe('"replace" removes the images of this type that are there now'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const limit = SINGLE.includes(args.image_type) ? 1 : SCREENSHOT_LIMIT;
      if (args.files.length > limit) throw new Error(`Google allows ${limit} ${args.image_type} per language.`);
      const app = await findApp(api, args.app);
      const files: Awaited<ReturnType<typeof readImage>>[] = [];
      for (const path of args.files) files.push(await readImage(path));
      return withEdit(api, app.packageName, async edit => {
        await requireLanguage(edit, args.language);
        const existing = await images(edit, args.language, args.image_type);
        if (args.mode === 'add' && existing.length + files.length > limit) {
          throw new Error(`There are ${existing.length} ${args.image_type} already, and Google allows ${limit}. Use mode "replace", or delete some first.`);
        }
        const what =
          args.mode === 'replace' && existing.length
            ? `replace all ${existing.length} ${args.image_type} with these ${files.length}`
            : `add ${files.length} ${args.image_type} to the ${existing.length} there now`;
        const asked = await confirm(server, ctx, {
          lines: [
            `${app.name} (${app.packageName}), ${args.language}: ${what}.`,
            ...files.map(f => `- ${quote(f.path, 120)}, ${Math.ceil(f.bytes.length / 1024)} KB`),
            'Everyone on Google Play sees them once Google has reviewed them.',
            'Your AI answer covers every image listed. If only some were made with AI, say No and upload them separately.',
          ],
          exact: { packageName: app.packageName, language: args.language, type: args.image_type, mode: args.mode, existing: existing.map(i => i.id), files: files.map(f => f.sha256) },
          questions: [{ name: 'ai', title: 'Were these images made with AI? Google records your answer.', choices: Object.keys(AI) }],
        });
        if (asked.stop) return asked.stop;

        const path = imagesPath(edit, args.language, args.image_type);
        if (args.mode === 'replace' && existing.length) await api.delete(path);
        const report = progress(ctx);
        for (const [i, file] of files.entries()) {
          try {
            await api.upload(path, file.bytes, file.type, { aiGeneratedState: AI[asked.answers.ai as keyof typeof AI] });
          } catch (error) {
            const reason = error instanceof ApiError ? error.message : String(error);
            throw new Error(`${basename(file.path)} was not accepted: ${reason} No image was changed.`);
          }
          await report?.(i + 1, files.length);
        }
        await edit.commit();
        return result({ app: app.name, language: args.language, imageType: args.image_type, saved: files.map(f => basename(f.path)) });
      });
    },
  );

  server.registerTool(
    'delete_images',
    {
      description: 'Delete screenshots or graphics for one language. The person is asked on a form first. Get the IDs from get_listing.',
      inputSchema: z.object({
        app: appArg,
        language: languageArg,
        image_type: imageTypeArg,
        ids: z.array(z.string()).optional().describe('Images to delete. Default: all of this type'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app: App = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        await requireLanguage(edit, args.language);
        const existing = await images(edit, args.language, args.image_type);
        const doomed = args.ids ? existing.filter(i => args.ids!.includes(i.id)) : existing;
        if (!doomed.length || (args.ids && doomed.length !== new Set(args.ids).size)) {
          throw new Error(`Those are not among the ${args.language} ${args.image_type}. There are: ${existing.map(i => i.id).join(', ') || 'none'}.`);
        }
        const asked = await confirm(server, ctx, {
          lines: [
            `${app.name} (${app.packageName}), ${args.language}: delete ${doomed.length} of ${existing.length} ${args.image_type}.`,
            ...doomed.map(i => `- image ${existing.indexOf(i) + 1} (${i.id}) ${i.url ?? ''}`.trim()),
            'They disappear from Google Play once Google has reviewed the change.',
          ],
          exact: { packageName: app.packageName, language: args.language, type: args.image_type, existing: existing.map(i => [i.id, i.sha256]), ids: doomed.map(i => i.id) },
        });
        if (asked.stop) return asked.stop;
        const path = imagesPath(edit, args.language, args.image_type);
        for (const image of doomed) await api.delete(`${path}/${segment(image.id)}`);
        await edit.commit();
        return result({ app: app.name, language: args.language, imageType: args.image_type, deleted: doomed.map(i => i.id) });
      });
    },
  );
}
