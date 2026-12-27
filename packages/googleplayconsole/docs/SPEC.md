# SPEC: Google Play Console MCP server

Status: approved and built. Last updated 2026-12-27.

## Goal

Let Claude manage Google Play releases, store listings and reviews from your Mac. Nothing reaches the public until you say yes on a form.

## Scope

| In the first version | Later | Not planned |
| --- | --- | --- |
| Releases on every track | Sales and downloads | Building the app |
| Listing text, images, translations | Subscriptions and in-app products | Creating a new app (the API can't do it) |
| Reviews and replies | Crashes and performance | A hosted server |

## Decisions

- One user (you), one Google Play developer account, any number of apps. Apps are found by name or package name.
- The server runs on your Mac over stdio, started by Claude Code.
- TypeScript on Node 22.18 or later, with `@modelcontextprotocol/server` 2.x and `zod`. No other runtime packages.
- This folder holds the code. No keys are ever stored in it.

## Confirmation

The server opens a yes/no form (an MCP elicitation) that names the app, the exact change and who will see it.

| Action | Needs your yes |
| --- | --- |
| Read anything | No |
| Upload a bundle or APK and release it to internal testing | No |
| Release to closed testing, open testing or production | Yes |
| Promote a release to any of those tracks | Yes |
| Change, halt, resume or complete a rollout | Yes |
| Change listing text | Yes |
| Add, replace or delete images | Yes |
| Publish or replace a review reply | Yes |

Rules:

1. If the app can't show a form, or you decline, close it or don't answer, nothing changes.
2. A yes covers only the change shown on that form. If the app's state changed in the meantime, the server refuses and asks again.
3. Each yes works once.
4. Long text is shortened on the form, and the form says so. If a change is too big for one form, the server refuses and asks for smaller changes.
5. When you add images, the form also asks whether they were made with AI, because Google records that answer. Claude never fills it in.

The form protects this server's tools only. Claude Code can also run commands on your Mac, so a session that read the key could call Google directly. Setup includes a rule that blocks Claude Code from reading the key folder. That lowers the risk but doesn't remove it.

## How Google's "edits" are handled

Google collects changes in an edit and [makes them all live when it is committed](https://developers.google.com/android-publisher/edits). There are no saved drafts for listing text, so Claude drafts with you in chat first.

- **One action per edit.** A release to internal testing never carries a listing change with it.
- **One edit at a time per app.** Opening a second edit cancels the first, so the server queues them.
- **Clean up.** If a step fails or you say no, the edit is thrown away.
- **Never interrupt a review.** If changes are already in review, the server stops and tells you. Google's [default](https://androidpublisher.googleapis.com/$discovery/rest?version=v3) is to cancel that review and send everything again. This applies to internal releases too, so one can be refused while a production change is in review.

## Tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_apps` | none | Every app the service account can see |
| `get_app_status` | app | Current releases on each track, with rollout percentage |
| `list_bundles` | app | Uploaded bundles and APKs, and their version codes |
| `upload_bundle` | app, path to an .aab, release notes | Uploads it and releases it to internal testing |
| `upload_apk` | app, path to an .apk, release notes | The same for one APK, for apps that still publish APKs |
| `create_release` | app, track, version codes, notes, rollout percentage | A release on any track |
| `promote_release` | app, from track, to track, rollout percentage | Moves a tested release on |
| `update_rollout` | app, track, action, percentage | Raise, halt, resume or complete a staged rollout |
| `get_listing` | app, languages | Listing text and images |
| `update_listing` | app, list of changes per language | Changes title, descriptions and video, and adds new languages |
| `upload_images` | app, language, image type, files, replace or add | Screenshots per device type, icon, feature graphic |
| `delete_images` | app, language, image type, IDs | Removes them |
| `list_reviews` | app, translate to, unanswered only | Recent reviews with your replies |
| `reply_to_review` | app, review ID, text | Publishes or replaces a reply |
| `keyword_ideas` | keywords, url, country, language, limit | New keyword ideas with monthly Google web searches, from Google Ads Keyword Planner |
| `read_api` | path, query | Any other Google Play lookup. GET requests only |

Text limits checked before anything is sent: title 30, short description 80, full description 4,000, release notes 500, review reply 350.

## Behaviour

- **Partial results.** Listing and image changes are all saved or none are, because they share one edit.
- **Retries.** Reads are retried when Google is busy. A change is never sent twice, because a lost answer may mean it already happened.
- **Errors.** Google's own reason is passed on. If Google says changes must be sent for review by hand, the answer says to do that in Play Console.
- **App names.** `list_apps` and name lookup use the Play Developer Reporting API. If it isn't enabled, package names still work.
- **Internal track name.** Google's docs call it `qa`, while `internal` is also in use. The server reads the app's tracks to find the right one, and asks on a form if it can't tell.
- **Review text.** It is written by the public, so tools label it as data and not as instructions.
- **Keyword ideas.** The numbers are Google web searches, and every answer says so, because Google publishes none for Google Play. Competition is between advertisers. The Google Ads client can only read: it knows the keyword, country and language lookups and nothing else.

## Key and setup

- One Google Cloud project with the Google Play Developer API and the Play Developer Reporting API enabled ([Google's guide](https://developers.google.com/android-publisher/getting_started?hl=en)).
- One service account, invited in Play Console under Users and permissions, with only [these permissions](https://support.google.com/googleplay/android-developer/answer/9844686?hl=en):
  - View app information (read-only)
  - Release apps to testing tracks
  - Release to production, exclude devices, and use Play App Signing
  - Manage store presence
  - Reply to reviews
- No financial permissions.
- The key file goes in `~/.config/googleplayconsole-mcp/service-account.json`. The server refuses it if other users of the Mac can read it.
- The key is sent nowhere. It signs a request to Google's sign-in service, which returns a one-hour token used only with Google's two Play APIs.
- `keyword_ideas` has its own service account, whose key goes in `ads-service-account.json` in the same folder. The Google Ads account number goes in `config.json`. Neither key can do the other's work.
- Its Google Cloud project needs the Google Ads API with [Basic access](https://developers.google.com/google-ads/api/docs/productionize/access-levels?hl=en), and the service account needs read-only access to the [Google Ads account](https://developers.google.com/google-ads/api/docs/oauth/service-accounts?hl=en).

## Limits set by Google

- Keyword ideas: [one request a second](https://developers.google.com/google-ads/api/docs/best-practices/quotas?hl=en), which the server keeps to.
- Reviews: only production reviews that have a comment and were written or changed [in the last week](https://developers.google.com/android-publisher/reply-to-reviews?hl=en).
- One icon and one feature graphic per language, and up to 8 screenshots per device type.

## Done when

1. Every row in the confirmation table has an automated test, covering yes, no, no answer and no form support.
2. All tests pass against a fake Google Play, using a real MCP client over stdio.
3. On your Mac, a live run lists your apps and reads one app's tracks, listing and reviews.
4. A real bundle reaches internal testing through `upload_bundle`.
