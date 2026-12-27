/**
 * Google collects changes in an "edit" and makes them all live when it is committed.
 * Opening a second edit for an app cancels the first, so edits for one app take turns.
 */
import type { GooglePlay } from './client.ts';
import { ApiError } from './signin.ts';
import { appPath } from './lookup.ts';

export interface Edit {
  /** `/androidpublisher/v3/applications/<package>/edits/<id>` */
  path: string;
  /** Checks the changes and makes them. Without this, the edit is thrown away. */
  commit(): Promise<void>;
}

const queues = new Map<string, Promise<unknown>>();

export function withEdit<T>(api: GooglePlay, packageName: string, run: (edit: Edit) => Promise<T>): Promise<T> {
  const turn = (queues.get(packageName) ?? Promise.resolve()).then(async () => {
    const edits = `${appPath(packageName)}/edits`;
    const { id } = await api.post<{ id: string }>(edits);
    const path = `${edits}/${encodeURIComponent(id)}`;
    let committed = false;
    try {
      return await run({
        path,
        async commit() {
          await api.post(`${path}:validate`);
          try {
            // Google's default would cancel a review that is under way and send everything again.
            await api.post(`${path}:commit`, undefined, { changesInReviewBehavior: 'ERROR_IF_IN_REVIEW' });
          } catch (error) {
            if (error instanceof ApiError && error.status < 500) throw error;
            throw new Error("Google didn't say whether it saved this, so it may or may not have happened. Check what's there before trying again.");
          }
          committed = true;
        },
      });
    } finally {
      // An edit that isn't thrown away here expires by itself.
      if (!committed) await api.delete(path).catch(() => {});
    }
  });
  queues.set(packageName, turn.catch(() => {}));
  return turn;
}
