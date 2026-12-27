# SPEC: App Store Connect MCP server

Status: approved and built, not yet run against Apple. Last updated 2026-12-27.

## Goal

Let Claude manage App Store releases, TestFlight builds, store listings and customer reviews from your Mac. Nothing reaches the public until you say yes on a form.

## Scope

| In the first version | Later | Not planned |
| --- | --- | --- |
| Releases and TestFlight | Sales and downloads | Building the app |
| Listing text, screenshots, translations | Subscriptions and in-app purchases | Creating a new app record (Apple allows this only on its website) |
| Reviews and replies | Crashes and performance | A hosted server |

## Decisions

- One user (you), one Apple team, any number of apps. Apps are found by name, bundle ID or Apple ID.
- The server runs on your Mac over stdio, started by Claude Code.
- TypeScript on Node 22.18 or later, with `@modelcontextprotocol/server` 2.x and `zod`. No other runtime packages.
- This folder holds the code. No keys are ever stored in it.

## Confirmation

The server opens a yes/no form (an MCP elicitation) that names the app, the exact change and who will see it.

| Action | Needs your yes |
| --- | --- |
| Read anything | No |
| Upload a build | No |
| Create or edit a draft version, its text or its screenshots | No |
| Give a build to internal TestFlight testers | No |
| Give a build to external testers | Yes |
| Change tester notes on a build that external testers already have | Yes |
| Change promotional text on the live version | Yes |
| Change a version that is no longer a draft, for example one in review | Yes |
| Submit for App Review, or withdraw a submission | Yes |
| Release an approved version | Yes |
| Turn on, turn off, pause, resume or finish a phased release | Yes |
| Publish, replace or remove a review reply | Yes |
| Delete screenshots, including draft ones | Yes |

Rules:

1. If the app can't show a form, or you decline, close it or don't answer, nothing changes.
2. A yes covers only the change shown on that form. If the app's state changed in the meantime, the server refuses and asks again.
3. Each yes works once.
4. Long text is shortened on the form, and the form says so. If a change is too big for one form, the server refuses and asks for smaller changes.
5. New versions are set to manual release, so Apple's approval alone never publishes an app.

The form protects this server's tools only. Claude Code can also run commands on your Mac, so a session that read the key could call Apple directly. Setup includes a rule that blocks Claude Code from reading the key folder. That lowers the risk but doesn't remove it.

## Tools

| Tool | Inputs | Result |
| --- | --- | --- |
| `list_apps` | none | Every app on the team |
| `get_app_status` | app | Live, draft and in-review versions, phased release, open submissions |
| `list_builds` | app, limit | Recent builds, their groups, uploads that failed or are still processing |
| `upload_build` | path to an .ipa | Uploads it. App, version and build number are read from the file |
| `list_testflight_groups` | app | Groups, marked internal or external |
| `add_build_to_group` | app, build, group, tester notes | Adds the build. For external groups, also sends it to Apple's beta review if needed |
| `create_version` | app, version, build, release setting | A new draft version |
| `update_version` | app, new number, build, release setting | Changes the draft |
| `submit_for_review` | app | Sends the draft to App Review |
| `cancel_submission` | app | Withdraws it |
| `release_version` | app | Puts an approved version on the store |
| `set_phased_release` | app, version, action | Controls the 7-day gradual rollout |
| `get_listing` | app, version, languages | Listing text and screenshots |
| `update_listing` | app, list of changes per language | Saves text and adds new languages |
| `upload_screenshots` | app, language, device size, files | Adds screenshots to the draft |
| `delete_screenshots` | app, language, device size, IDs | Removes them |
| `list_reviews` | app, stars, country, unanswered only | Reviews with your replies |
| `reply_to_review` | review ID, text | Publishes or replaces a reply |
| `delete_review_reply` | review ID | Removes a reply |
| `read_api` | path, query | Any other App Store Connect lookup. GET requests only |
| `search_popularity` | country, category, text, week or month | Most searched App Store terms, from Apple Ads |
| `keyword_suggestions` | app, starting words | Keyword ideas with popularity, one list per word, from Apple Ads |

The two keyword tools only read. The server's Apple Ads code knows just those two queries, so it can't create a campaign or spend money.

Tools that act on an app also take a platform, which is iOS unless you say otherwise.

Text limits checked before anything is sent: name 30, subtitle 30, keywords 100, promotional text 170, description 4,000, what's new 4,000.

## Behaviour

- **Partial results.** When one language or one screenshot fails, the answer lists what was saved and what failed.
- **Retries.** Reads are retried when Apple is busy. A change is never sent twice, because a lost answer may mean it already happened.
- **Errors.** Apple's own reason is passed on, including the detailed reasons for a refused submission.
- **Upload failure.** The unfinished upload is cleared so the same build number can be used again, and the answer suggests Apple's Transporter app.
- **Review text.** It is written by the public, so tools label it as data and not as instructions.

## Key and setup

- One team API key with the App Manager role, created by an Admin under Users and Access → Integrations → Team Keys ([Apple's guide](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api.md)). Apple lets you download it once.
- Files in `~/.config/appstoreconnect-mcp/`: `config.json` with `keyId` and `issuerId`, and `AuthKey_<keyId>.p8`.
- The server refuses a key file that other users of the Mac can read.
- The key is sent nowhere. It signs a 15-minute token that goes only to `api.appstoreconnect.apple.com`.
- A team key can reach every app on the team, whatever its role.
- Apple Ads uses the [Platform API](https://developer.apple.com/documentation/apple-ads-platform-api) with its own login, needed only for the keyword tools: `apple-ads.json` (`clientId`, `teamId`, `keyId`, and `adAccountId` if there are several) and `apple-ads-private-key.pem` in the same folder. Use a user with the API Account Read Only role. The secret it signs goes only to `appleid.apple.com`, and the token only to `api.ads.apple.com`.

## Done when

1. Every row in the confirmation table has an automated test, covering yes, no, no answer and no form support.
2. All tests pass against a fake App Store Connect, using a real MCP client over stdio.
3. On your Mac, a live run lists your apps and reads one app's status, listing and reviews.
4. A real build reaches internal TestFlight testers through `upload_build` and `add_build_to_group`.

## To check in the live runs

- **App Manager role.** It should cover every tool here, but I couldn't confirm it from Apple's role table.
- **Direct upload.** Apple's [build uploads page](https://developer.apple.com/documentation/appstoreconnectapi/build-uploads.md) describes it, while the [apps page](https://developer.apple.com/documentation/appstoreconnectapi/apps.md) says to use Xcode or Transporter.
- **Apple Ads.** Both keyword tools ran live on 2026-12-27. Still open: whether the read-only role is enough, and whether other accounts need a campaign or payment method. Seen live and handled: suggestions can't be sorted by popularity, only the first starting word counts, and the country filter changes nothing.
- **Forms outside Claude Code.** [Claude's docs](https://claude.com/docs/connectors/building/elicitation) confirm forms for servers added to Claude Code. Regular chats in the desktop app are unconfirmed for a server on your Mac.
