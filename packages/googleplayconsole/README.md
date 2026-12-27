# Google Play Console MCP server

Lets Claude Code manage your Google Play releases, store listings and reviews from your Mac.
Anything the public can see, and anything that deletes, first opens a form that only you can answer.

What it does and why is in [docs/SPEC.md](docs/SPEC.md).

## Set up

You need Node 22.18 or later (`node --version`).

### 1. Add your key

1. In a Google Cloud project, enable the [Google Play Developer API](https://console.developers.google.com/apis/api/androidpublisher.googleapis.com/). Search the API Library for **Google Play Developer Reporting API** and enable it too.
2. [Create a service account](https://console.cloud.google.com/iam-admin/serviceaccounts). Open it, then under **Keys** add a new JSON key and download it.
3. In Play Console, under [Users and permissions](https://play.google.com/console/users-and-permissions), invite the service account's email address with only these permissions:
   - View app information (read-only)
   - Release apps to testing tracks
   - Release to production, exclude devices, and use Play App Signing
   - Manage store presence
   - Reply to reviews
4. Put the key in a private folder, replacing the file name:

```sh
mkdir -p ~/.config/googleplayconsole-mcp && chmod 700 ~/.config/googleplayconsole-mcp
mv ~/Downloads/YOUR-KEY-FILE.json ~/.config/googleplayconsole-mcp/service-account.json
chmod 600 ~/.config/googleplayconsole-mcp/service-account.json
```

Give it no financial permissions. Never paste the key into a chat or copy it into a project folder.

### 2. Stop Claude from reading the key

Add this to `~/.claude/settings.json`, merging it with any `permissions` you already have:

```json
{
  "permissions": {
    "deny": [
      "Read(~/.config/googleplayconsole-mcp/**)",
      "Edit(~/.config/googleplayconsole-mcp/**)"
    ]
  }
}
```

This blocks Claude Code's file tools and common commands such as `cat`. It does not block a script that opens the file itself, so it lowers the risk without removing it ([permission rules](https://code.claude.com/docs/en/permissions)).

### 3. Add the server to Claude Code

```sh
claude mcp add --scope user googleplayconsole -- npx -y @imanng/googleplayconsole-mcp
```

It downloads the server from npm the first time, so the first start is slower.
If Claude Code can't find `npx`, which can happen with nvm, [run it from source](#run-from-source) with full paths instead.

Then start Claude Code and ask: "List my apps on Google Play."

## Set up keyword ideas

Only `keyword_ideas` needs this, and it works without the Google Play key. It suggests keywords with their monthly searches from Google Ads Keyword Planner.
The numbers are for Google web search. Google doesn't publish search volumes for Google Play, so use them to compare terms.

You need a Google Ads account. The API is [free to use](https://developers.google.com/google-ads/api/docs/productionize/access-levels?hl=en).

1. In a Google Cloud project, enable the [Google Ads API](https://console.cloud.google.com/apis/library/googleads.googleapis.com).
2. On the project's [Google Ads API Overview page](https://console.cloud.google.com/google/ads-apis/overview), apply for **Basic** access. Explorer access can't read keyword ideas. Google asks for [brand verification](https://developers.google.com/ads/blog/posts/2026/09/new-onboarding-experience-for-google-ads-api?hl=en) of the project first.
3. In the same project, create a second service account and download a JSON key for it. Keeping it apart from the Google Play one means neither key can do the other's work.
4. In Google Ads, under **Admin > Access and security**, add this service account's email address with **Read only** access.
5. Put the key and your Google Ads account number in the private folder, replacing the file name and the number:

```sh
mkdir -p ~/.config/googleplayconsole-mcp && chmod 700 ~/.config/googleplayconsole-mcp
mv ~/Downloads/YOUR-ADS-KEY-FILE.json ~/.config/googleplayconsole-mcp/ads-service-account.json
chmod 600 ~/.config/googleplayconsole-mcp/ads-service-account.json
echo '{ "googleAds": { "customerId": "123-456-7890" } }' > ~/.config/googleplayconsole-mcp/config.json
```

If you added the service account to a manager account instead, also add `"loginCustomerId"` with the manager account's number, next to `"customerId"`.

Then restart Claude Code and ask: "Find keyword ideas for a ticket collecting app in Vietnam."

## What asks you first

| Happens at once | Opens a form |
| --- | --- |
| Reading anything | Releasing or promoting to closed testing, open testing or production |
| Uploading a bundle or APK and releasing it to internal testing | Raising, halting, resuming or completing a rollout |
| Releasing an uploaded bundle to internal testing | Changing listing text |
| | Adding, replacing or deleting images (it also asks whether they were made with AI) |
| | Publishing or replacing a review reply |

Releasing to internal testing may also send changes you left unsent in Play Console.

A form also opens if the server can't tell which of your tracks is internal testing.
If the app you're using can't show a form, those actions are refused. Forms are known to work in Claude Code in the terminal and in local sessions of the desktop app's Code tab.

The server uploads finished files; it doesn't build them. `upload_apk` releases one APK and is only for apps that still publish APKs.

Google has no drafts for listing text or images. Agree the wording with Claude in chat before it saves.
Use one Claude Code session at a time for the same app, because two would cancel each other's changes.

## Tools

`list_apps`, `get_app_status`, `list_bundles`, `upload_bundle`, `upload_apk`, `create_release`, `promote_release`, `update_rollout`, `get_listing`, `update_listing`, `upload_images`, `delete_images`, `list_reviews`, `reply_to_review`, `keyword_ideas`, `read_api`.

## Run from source

Use this to change the code, or if your agent can't find `npx`.

```sh
git clone https://github.com/imanng/app-console-mcp.git
cd app-console-mcp
npm install
npm run check
```

`check` builds both servers and runs their tests against fake APIs. It doesn't touch your accounts.

Then, from the same folder, add the server to Claude Code:

```sh
claude mcp add --scope user googleplayconsole -- "$(which node)" "$PWD/packages/googleplayconsole/bin.js"
```

The full path to `node` matters if you use nvm. After moving the folder or switching Node versions, run `claude mcp remove --scope user googleplayconsole` and add it again.
