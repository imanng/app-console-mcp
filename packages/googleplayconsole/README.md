# Google Play Console MCP server

Lets Claude Code manage your Google Play releases, store listings and reviews from your Mac.
Anything the public can see, and anything that deletes, first opens a form that only you can answer.

What it does and why is in [docs/SPEC.md](docs/SPEC.md).

## Set up

You need Node 22.18 or later (`node --version`).

### 1. Build

```sh
cd ~/Desktop/wp/app-console-mcp
npm install
npm run check
```

`check` builds both servers and runs their tests against fake APIs. It doesn't touch your accounts.

### 2. Add your key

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

Give it no financial permissions. Never paste the key into a chat or copy it into this folder.

### 3. Stop Claude from reading the key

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

### 4. Add the server to Claude Code

```sh
claude mcp add --scope user googleplayconsole -- "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/googleplayconsole/bin.js"
```

The full path to `node` matters if you use nvm. After switching Node versions, remove the server with `claude mcp remove --scope user googleplayconsole` and add it again.

Then start Claude Code and ask: "List my apps on Google Play."

## What asks you first

| Happens at once | Opens a form |
| --- | --- |
| Reading anything | Releasing or promoting to closed testing, open testing or production |
| Uploading a bundle or APK and releasing it to internal testing | Raising, halting, resuming or completing a rollout |
| Releasing an uploaded bundle to internal testing | Changing listing text |
| | Adding, replacing or deleting images (it also asks whether they were made with AI) |
| | Publishing or replacing a review reply |

A form also opens if the server can't tell which of your tracks is internal testing.
If the app you're using can't show a form, those actions are refused. Forms are known to work in Claude Code in the terminal and in local sessions of the desktop app's Code tab.

The server uploads finished files; it doesn't build them. `upload_apk` releases one APK and is only for apps that still publish APKs.

Google has no drafts for listing text or images. Agree the wording with Claude in chat before it saves.
Use one Claude Code session at a time for the same app, because two would cancel each other's changes.

## Tools

`list_apps`, `get_app_status`, `list_bundles`, `upload_bundle`, `upload_apk`, `create_release`, `promote_release`, `update_rollout`, `get_listing`, `update_listing`, `upload_images`, `delete_images`, `list_reviews`, `reply_to_review`, `read_api`.

## Not yet checked against Google

The tests use a fake Google Play. These need a run with your key:

- That `get_app_status` shows your internal testing track as `qa` or `internal`. Check this first if you also have a closed testing track with one of those names.
- Whether releasing to internal testing also sends changes you left unsent in Play Console. Try it with a harmless one waiting. If it does, tell Claude, because internal releases should then ask you first.
- That a staged rollout keeps the earlier releases on the track. Try the first one on a closed testing track.
- That uploading a real .aab or .apk works.
