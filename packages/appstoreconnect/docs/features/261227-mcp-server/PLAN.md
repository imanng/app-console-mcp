# PLAN: App Store Connect MCP server

Builds what [SPEC.md](SPEC.md) describes. Each step ends with a check that must pass before the next one starts.

## Steps

All building steps are done and tested against a fake Apple. The live runs and the README check wait for your key, so later steps were built before the first live run.

- [x] **1. Project base.** `package.json`, TypeScript settings, `.gitignore` that blocks keys, and an empty server that starts over stdio.
  - Check: a real MCP client connects and lists the tools.
- [x] **2. Apple connection.** Read the key, sign tokens, follow paging, retry reads, pass on Apple's errors.
  - Check: tests against a fake API verify the signature, paging, retries, and that changes are never retried.
- [x] **3. Confirmation form.** One shared function that every public action goes through.
  - Check: tests for yes, no, closed form, no form support, a changed app state and a reused answer. All but the first must change nothing.
- [x] **4. Reading tools.** `list_apps`, `get_app_status`, `list_builds`, `list_testflight_groups`, `get_listing`, `list_reviews`, `read_api`.
  - Check: tests for each, including wrong and ambiguous app names, and `read_api` refusing anything that isn't a plain Apple path.
- [ ] **5. First live run, reading only.** You create the key. The server reads one of your apps.
  - Check: the answers match what App Store Connect shows.
- [x] **6. Builds and TestFlight.** `upload_build`, `add_build_to_group`.
  - Check: tests for reading the .ipa, uploading in parts, clearing a failed upload, and internal against external groups.
- [x] **7. Listing.** `update_listing`, `upload_screenshots`, `delete_screenshots`.
  - Check: tests for text limits, new languages, partial failures and the live promotional text form.
- [x] **8. Releases.** `create_version`, `update_version`, `submit_for_review`, `cancel_submission`, `release_version`, `set_phased_release`.
  - Check: a test runs the whole path from draft to released, with a form at each public step.
- [x] **9. Review replies.** `reply_to_review`, `delete_review_reply`.
  - Check: tests confirm the form shows the review, the old reply and the new one.
- [ ] **10. Second live run.** Upload a real build to internal testers.
  - Check: the build appears in TestFlight. Nothing public is touched.
- [ ] **11. README.** Key setup, the command that adds the server to Claude Code, and the rule that blocks reading the key folder.
  - Check: following it from the start on your Mac works.

## What I need from you

| When | What |
| --- | --- |
| Before step 1 | Your OK on SPEC.md and this plan |
| Step 5 | A team API key with the App Manager role, placed in `~/.config/appstoreconnect-mcp/`. Don't paste it in chat |
| Step 5 | The name of an app that is safe to test with |
| Step 10 | A finished .ipa with a new build number |

## File layout

```
src/
  index.ts      starts the server
  server.ts     registers the tools
  config.ts     reads the key and its IDs
  client.ts     talks to Apple
  ipa.ts        reads version and build number from an .ipa
  lookup.ts     finds apps, versions and builds
  tools/        apps, builds, versions, listing, reviews
test/
  fake-api.ts   a fake App Store Connect
  *.test.ts
```

The yes/no form, `confirm.ts`, is shared by both servers and sits in `packages/shared/`.

## Order across the two servers

This server goes first. The Google Play server then reuses its confirmation form and test setup.
