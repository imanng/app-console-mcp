# PLAN: Google Play Console MCP server

Builds what [SPEC.md](SPEC.md) describes. Each step ends with a check that must pass before the next one starts.

## Steps

All building steps are done and tested against a fake Google. The live runs and the README check wait for your key, so later steps were built before the first live run.

- [x] **1. Project base.** `package.json`, TypeScript settings, `.gitignore` that blocks keys, and an empty server that starts over stdio.
  - Check: a real MCP client connects and lists the tools.
- [x] **2. Google connection.** Read the key, get and renew tokens, follow paging, retry reads, pass on Google's errors.
  - Check: tests against a fake API verify the sign-in request, renewal, paging, retries, and that changes are never retried.
- [x] **3. Confirmation form.** Copied from the App Store Connect server, with the extra AI question for images.
  - Check: tests for yes, no, closed form, no form support, a changed app state and a reused answer. All but the first must change nothing.
- [x] **4. Edits.** One shared function that opens an edit, runs one action, checks it, then commits or throws it away.
  - Check: tests for queueing per app, clean-up after a failure or a no, and stopping when a review is in progress.
- [x] **5. Reading tools.** `list_apps`, `get_app_status`, `list_bundles`, `get_listing`, `list_reviews`, `read_api`.
  - Check: tests for each, including wrong app names, a missing Reporting API, and `read_api` refusing anything that isn't a plain Google Play path.
- [ ] **6. First live run, reading only.** You create the service account. The server reads one of your apps.
  - Check: the answers match what Play Console shows.
- [x] **7. Internal testing.** `upload_bundle`.
  - Check: tests for the upload, release notes and finding the internal track.
- [x] **8. Releases.** `create_release`, `promote_release`, `update_rollout`.
  - Check: a test takes one release from internal testing to 100% of production, with a form at each public step.
- [x] **9. Listing.** `update_listing`, `upload_images`, `delete_images`.
  - Check: tests for text limits, new languages, the before-and-after text on the form, and all-or-nothing saving.
- [x] **10. Review replies.** `reply_to_review`.
  - Check: tests confirm the form shows the review, the old reply and the new one.
- [ ] **11. Second live run.** Upload a real bundle to internal testing, with one harmless unsent change waiting in Play Console.
  - Check: the build reaches testers, and we learn whether the waiting change was sent.
- [ ] **12. Third live run.** Start and change a rollout on a closed testing track.
  - Check: earlier releases on the track stay as they were.
- [ ] **13. README.** Service account setup, the command that adds the server to Claude Code, and the rule that blocks reading the key folder.
  - Check: following it from the start on your Mac works.

## What I need from you

| When | What |
| --- | --- |
| Before step 1 | Your OK on SPEC.md and this plan |
| Step 6 | A service account with the permissions in SPEC.md, and its key in `~/.config/googleplayconsole-mcp/`. Don't paste it in chat |
| Step 6 | The name of an app that is safe to test with |
| Step 11 | A finished .aab with a new version code |
| Step 12 | Your yes on each form, and a closed testing track to use |

## File layout

```
src/
  index.ts      starts the server
  server.ts     registers the tools
  config.ts     reads the key
  client.ts     signs in and talks to Google
  edits.ts      opens, commits and discards edits
  lookup.ts     finds apps and tracks
  tools/        apps, releases, listing, reviews
test/
  fake-api.ts   a fake Google Play
  *.test.ts
```

The yes/no form, `confirm.ts`, is shared by both servers and sits in `packages/shared/`.

## Order across the two servers

This server is built second and reuses the confirmation form and test setup from the App Store Connect server.
