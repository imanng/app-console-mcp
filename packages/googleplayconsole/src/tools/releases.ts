import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { ServerContext } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { choose, confirm, quote, type Stop } from '../../../shared/confirm.ts';
import { withEdit, type Edit } from '../edits.ts';
import {
  appArg, audience, describeRelease, findApp, internalTrack, INTERNAL_NAMES, languageArg, listTracks, segment,
  type App, type Release, type Track,
} from '../lookup.ts';
import { PUBLIC, progress, READ, result, type Deps } from '../tool.ts';

const NOTES_LIMIT = 500;

const UPLOADS = [
  {
    tool: 'upload_bundle',
    collection: 'bundles',
    extension: '.aab',
    kind: 'an Android App Bundle (.aab)',
    description: 'Upload a built .aab and release it to internal testing. Only your internal testers get it, so there is no form.',
  },
  {
    tool: 'upload_apk',
    collection: 'apks',
    extension: '.apk',
    kind: 'an APK (.apk)',
    description:
      'Upload one built .apk and release it to internal testing. Only for apps that still publish APKs: apps created since August 2021 need a .aab, so use upload_bundle. Only your internal testers get it, so there is no form.',
  },
] as const;

const notesArg = z
  .array(z.strictObject({ language: languageArg, text: z.string().min(1) }))
  .optional()
  .describe(`"What's new" text, one entry per language, at most ${NOTES_LIMIT} characters each`);
const percentArg = z
  .number()
  .gt(0)
  .max(100)
  .optional()
  .describe('Share of users who get it first, in percent. Leave out to release to everyone on the track.');
const trackArg = z.string().min(1).describe('Track name: internal, alpha, beta, production, or the name of a closed testing track');

type Notes = z.infer<typeof notesArg>;

function checkNotes(notes: Notes): void {
  for (const note of notes ?? []) {
    const length = [...note.text].length;
    if (length > NOTES_LIMIT) throw new Error(`The ${note.language} release notes are ${length} characters. Google allows ${NOTES_LIMIT}.`);
  }
}

function newRelease(versionCodes: string[], notes: Notes, percent: number | undefined, name?: string): Release {
  const staged = percent !== undefined && percent < 100;
  return {
    ...(name ? { name } : {}),
    versionCodes,
    ...(notes?.length ? { releaseNotes: notes } : {}),
    ...(staged ? { status: 'inProgress', userFraction: Number((percent / 100).toFixed(6)) } : { status: 'completed' }),
  };
}

/** A staged release leaves the full one in place for everyone else; a full release replaces what is there. */
function releasesAfter(before: Release[], added: Release): Release[] {
  return added.status === 'inProgress' ? [added, ...before.filter(r => r.status === 'completed')] : [added];
}

function trackLines(app: App, track: string, before: Release[], after: Release[]): string[] {
  const added = after[0]!;
  return [
    `${app.name} (${app.packageName}): release to ${audience(track)}.`,
    `Now on this track: ${before.map(describeRelease).join('; ') || 'nothing'}.`,
    `After: ${after.map(describeRelease).join('; ')}.`,
    ...(added.releaseNotes ?? []).map(n => `Release notes ${n.language}: ${quote(n.text, 200)}`),
  ];
}

function findTrack(tracks: Track[], name: string): Track {
  const found = tracks.find(t => t.track === name);
  if (found) return found;
  throw new Error(`There is no track "${name}". Tracks: ${tracks.map(t => t.track).join(', ') || 'none'}.`);
}

async function fileHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function checkFile(path: string, extension: string, kind: string): Promise<void> {
  const info = await stat(path).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`There is no file at ${path}.`);
  const file = await open(path, 'r');
  try {
    const start = Buffer.alloc(2);
    await file.read(start, 0, 2, 0);
    if (start.toString() !== 'PK' || !path.toLowerCase().endsWith(extension)) throw new Error(`${path} is not ${kind}.`);
  } finally {
    await file.close();
  }
}

export function registerReleases({ server, api }: Deps): void {
  /** Which track to treat as internal testing: worked out from the app's tracks, or picked by the person on a form. */
  async function pickInternal(ctx: ServerContext, app: App, tracks: Track[], what: string, exact: unknown): Promise<{ stop: Stop } | { stop?: undefined; track: string }> {
    const known = internalTrack(tracks);
    if (known) return { track: known };
    const asked = await choose(
      server,
      ctx,
      {
        lines: [
          `${app.name} (${app.packageName}): ${what} to internal testing.`,
          "Google uses two names for the internal testing track, and this app's tracks don't settle which one it is.",
          `Its tracks: ${tracks.map(t => `${t.track} (${(t.releases ?? []).map(describeRelease).join('; ') || 'empty'})`).join(', ') || 'none'}.`,
          'Pick the one that is internal testing. The release goes there.',
        ],
        exact: { packageName: app.packageName, tracks, ...(exact as object) },
      },
      { name: 'track', title: 'Which track is internal testing?', choices: INTERNAL_NAMES },
    );
    return asked.stop ? asked : { track: asked.answers.track! };
  }

  const put = (edit: Edit, track: string, releases: Release[]) => api.put(`${edit.path}/tracks/${segment(track)}`, { track, releases });

  /** Releases to a track. Internal testing happens at once; anywhere else asks first. */
  async function release(
    ctx: ServerContext,
    edit: Edit,
    app: App,
    wanted: string,
    tracks: Track[],
    added: Release,
  ) {
    let track: string;
    let internal = false;
    if (INTERNAL_NAMES.includes(wanted)) {
      if (added.status === 'inProgress') throw new Error("Internal testing can't be rolled out in steps. Leave out rollout_percent.");
      const picked = await pickInternal(ctx, app, tracks, `release ${describeRelease(added)}`, { added });
      if (picked.stop) return picked.stop;
      track = picked.track;
      internal = true;
    } else {
      track = findTrack(tracks, wanted).track;
    }
    const before = tracks.find(t => t.track === track)?.releases ?? [];
    const after = releasesAfter(before, added);
    if (!internal) {
      const asked = await confirm(server, ctx, {
        lines: [...trackLines(app, track, before, after), 'People on this track get it once Google has reviewed it.'],
        exact: { packageName: app.packageName, track, before, after },
      });
      if (asked.stop) return asked.stop;
    }
    await put(edit, track, after);
    await edit.commit();
    return result({ app: app.name, track, releases: after.map(describeRelease) });
  }

  server.registerTool(
    'get_app_status',
    {
      description: "Show the releases on each of an app's tracks, with rollout percentage.",
      inputSchema: z.object({ app: appArg }),
      annotations: READ,
    },
    async args => {
      const app = await findApp(api, args.app);
      const tracks = await withEdit(api, app.packageName, edit => listTracks(api, edit.path));
      return result({
        app,
        tracks: tracks.map(t => ({
          track: t.track,
          releases: (t.releases ?? []).map(r => ({
            name: r.name,
            versionCodes: r.versionCodes,
            status: r.status,
            rolloutPercent: r.userFraction && Number((r.userFraction * 100).toFixed(4)),
            releaseNotes: r.releaseNotes,
          })),
        })),
      });
    },
  );

  server.registerTool(
    'list_bundles',
    { description: "List an app's uploaded bundles and APKs, their version codes and the tracks they are on.", inputSchema: z.object({ app: appArg }), annotations: READ },
    async args => {
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const [{ bundles = [] }, { apks = [] }, tracks] = await Promise.all([
          api.get<{ bundles?: { versionCode: number; sha256?: string }[] }>(`${edit.path}/bundles`),
          api.get<{ apks?: { versionCode: number; binary?: { sha256?: string } }[] }>(`${edit.path}/apks`),
          listTracks(api, edit.path),
        ]);
        const uploaded = [
          ...bundles.map(b => ({ versionCode: b.versionCode, format: 'aab', sha256: b.sha256 })),
          ...apks.map(a => ({ versionCode: a.versionCode, format: 'apk', sha256: a.binary?.sha256 })),
        ];
        return result({
          app: app.name,
          bundles: uploaded
            .sort((a, b) => b.versionCode - a.versionCode)
            .map(b => ({ ...b, tracks: tracks.filter(t => t.releases?.some(r => r.versionCodes?.includes(String(b.versionCode)))).map(t => t.track) })),
        });
      });
    },
  );

  for (const { tool, collection, extension, kind, description } of UPLOADS) {
    server.registerTool(
      tool,
      {
        description,
        inputSchema: z.object({ app: appArg, file_path: z.string().min(1).describe(`Full path to the ${extension}`), release_notes: notesArg }),
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      async (args, ctx) => {
        checkNotes(args.release_notes);
        await checkFile(args.file_path, extension, kind);
        const app = await findApp(api, args.app);
        const sha256 = await fileHash(args.file_path);
        return withEdit(api, app.packageName, async edit => {
          const tracks = await listTracks(api, edit.path);
          const picked = await pickInternal(ctx, app, tracks, `upload ${basename(args.file_path)} and release it`, { sha256, notes: args.release_notes });
          if (picked.stop) return picked.stop;
          const report = progress(ctx);
          await report?.(0, 1);
          const { versionCode } = await api.uploadFile<{ versionCode: number }>(`${edit.path}/${collection}`, args.file_path);
          await report?.(1, 1);
          const added = newRelease([String(versionCode)], args.release_notes, undefined);
          await put(edit, picked.track, [added]);
          await edit.commit();
          return result({ app: app.name, versionCode, track: picked.track, note: 'Released to internal testing.' });
        });
      },
    );
  }

  server.registerTool(
    'create_release',
    {
      description:
        'Release already uploaded version codes to a track. Internal testing happens at once; closed testing, open testing and production ask the person on a form first.',
      inputSchema: z.object({
        app: appArg,
        track: trackArg,
        version_codes: z.array(z.number().int().positive()).min(1).describe('Version codes from list_bundles'),
        release_notes: notesArg,
        rollout_percent: percentArg,
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      checkNotes(args.release_notes);
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const [tracks, { bundles = [] }, { apks = [] }] = await Promise.all([
          listTracks(api, edit.path),
          api.get<{ bundles?: { versionCode: number }[] }>(`${edit.path}/bundles`),
          api.get<{ apks?: { versionCode: number }[] }>(`${edit.path}/apks`),
        ]);
        const uploaded = new Set([...bundles, ...apks].map(b => b.versionCode));
        const missing = args.version_codes.filter(code => !uploaded.has(code));
        if (missing.length) throw new Error(`Version code ${missing.join(', ')} has not been uploaded. Uploaded: ${[...uploaded].join(', ') || 'none'}.`);
        return release(ctx, edit, app, args.track, tracks, newRelease(args.version_codes.map(String), args.release_notes, args.rollout_percent));
      });
    },
  );

  server.registerTool(
    'promote_release',
    {
      description: 'Release what is on one track to another, with the same version codes and release notes. The person is asked on a form first, unless the target is internal testing.',
      inputSchema: z.object({ app: appArg, from: trackArg, to: trackArg, rollout_percent: percentArg }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const tracks = await listTracks(api, edit.path);
        let from = args.from;
        if (INTERNAL_NAMES.includes(from)) {
          const filled = tracks.filter(t => INTERNAL_NAMES.includes(t.track) && t.releases?.length);
          const known = internalTrack(tracks) ?? (filled.length === 1 ? filled[0]!.track : undefined);
          if (!known) throw new Error("Can't tell which track is internal testing. Use create_release with the version codes instead.");
          from = known;
        }
        const live = (findTrack(tracks, from).releases ?? []).filter(r => (r.status === 'completed' || r.status === 'inProgress') && r.versionCodes?.length);
        const newest = (r: Release) => Math.max(...r.versionCodes!.map(Number));
        const source = live.sort((a, b) => newest(b) - newest(a))[0];
        if (!source) throw new Error(`There is no release on ${from} to promote.`);
        return release(ctx, edit, app, args.to, tracks, newRelease(source.versionCodes!, source.releaseNotes, args.rollout_percent, source.name));
      });
    },
  );

  server.registerTool(
    'update_rollout',
    {
      description: 'Raise, halt, resume or complete a staged rollout. The person is asked on a form first.',
      inputSchema: z.object({
        app: appArg,
        track: trackArg,
        action: z.enum(['raise', 'halt', 'resume', 'complete']),
        percent: z.number().gt(0).lt(100).optional().describe('New share of users, for "raise"'),
      }),
      annotations: PUBLIC,
    },
    async (args, ctx) => {
      const app = await findApp(api, args.app);
      return withEdit(api, app.packageName, async edit => {
        const tracks = await listTracks(api, edit.path);
        const wanted = INTERNAL_NAMES.includes(args.track) ? (internalTrack(tracks) ?? args.track) : args.track;
        const { track, releases: before = [] } = findTrack(tracks, wanted);
        const staged = before.find(r => r.status === 'inProgress' || r.status === 'halted');
        if (!staged) throw new Error(`There is no staged rollout on ${track}. It has: ${before.map(describeRelease).join('; ') || 'nothing'}.`);

        let next: Release;
        if (args.action === 'raise') {
          if (staged.status === 'halted') throw new Error('The rollout is halted. Resume it first.');
          if (args.percent === undefined || args.percent / 100 <= (staged.userFraction ?? 0)) {
            throw new Error(`Give a percent higher than the current ${describeRelease(staged)}. To reach everyone, use "complete".`);
          }
          next = { ...staged, userFraction: Number((args.percent / 100).toFixed(6)) };
        } else if (args.action === 'halt') {
          if (staged.status !== 'inProgress') throw new Error('The rollout is already halted.');
          next = { ...staged, status: 'halted' };
        } else if (args.action === 'resume') {
          if (staged.status !== 'halted') throw new Error('The rollout is not halted.');
          next = { ...staged, status: 'inProgress' };
        } else {
          const { userFraction: _, ...rest } = staged;
          next = { ...rest, status: 'completed' };
        }
        // Once everyone has the new release, the older full release goes.
        const after = args.action === 'complete' ? [next, ...before.filter(r => r.status === 'draft')] : before.map(r => (r === staged ? next : r));

        const effect = {
          raise: 'More users get this version.',
          halt: 'No more users get this version. Those who already have it keep it.',
          resume: 'Users start getting this version again.',
          complete: "Everyone on this track gets this version. This can't be undone.",
        }[args.action];
        const asked = await confirm(server, ctx, {
          lines: [
            `${app.name} (${app.packageName}): ${args.action} the rollout on ${audience(track)}.`,
            `Now: ${before.map(describeRelease).join('; ')}.`,
            `After: ${after.map(describeRelease).join('; ')}.`,
            effect,
          ],
          exact: { packageName: app.packageName, track, before, after },
        });
        if (asked.stop) return asked.stop;
        await put(edit, track, after);
        await edit.commit();
        return result({ app: app.name, track, releases: after.map(describeRelease) });
      });
    },
  );
}
