# App Store Connect MCP server

Lets a coding agent such as Claude Code or Codex manage your App Store releases, TestFlight builds, store listings and reviews from your Mac, and research keywords in Apple Ads.
Anything the public can see, and anything that deletes, first opens a form for you to answer.

It is a local (stdio) [MCP](https://modelcontextprotocol.io) server, so any agent that speaks MCP can start it.
What it does and why is in [docs/features/261227-mcp-server/SPEC.md](docs/features/261227-mcp-server/SPEC.md).

## Set up

You need Node 22.18 or later (`node --version`).

### 1. Build

```sh
cd ~/Desktop/wp/app-console-mcp
npm install
npm run check
```

`check` builds both servers and runs their tests against fake APIs. It doesn't touch your accounts.

### 2. Set up your key

1. An Admin creates a **team key** with the **App Manager** role in App Store Connect, under Users and Access → Integrations → Team Keys ([Apple's guide](https://developer.apple.com/documentation/appstoreconnectapi/creating-api-keys-for-app-store-connect-api)).
2. Note the key ID and the issuer ID, and download the `.p8` file. Apple lets you download it once.
3. Put them in a private folder, replacing the three values:

```sh
mkdir -p ~/.config/appstoreconnect-mcp && chmod 700 ~/.config/appstoreconnect-mcp
mv ~/Downloads/AuthKey_YOURKEYID.p8 ~/.config/appstoreconnect-mcp/
chmod 600 ~/.config/appstoreconnect-mcp/AuthKey_YOURKEYID.p8
printf '{ "keyId": "YOURKEYID", "issuerId": "YOUR-ISSUER-ID" }\n' > ~/.config/appstoreconnect-mcp/config.json
```

Never paste the key into a chat or copy it into this folder.

### 3. Connect your agent

| Agent | Approval forms | Keeping it away from the key |
| --- | --- | --- |
| [Claude Code](#claude-code) | Work | Deny rules |
| [Codex CLI](#codex-cli) | Handled in its code, not tried with this server | Permission profile |
| [Cursor / Grok Build](#cursor--grok-build) | Listed in its docs, not tried | A setting that asks first |
| [VS Code and Copilot CLI](#vs-code-and-copilot-cli) | Not tried | None found |
| [Antigravity CLI](#antigravity-cli) | Not in its docs | Deny rule, not tried |
| [Gemini CLI](#gemini-cli) | Not in its docs | None found |
| [Claude Desktop chat](#claude-desktop-chat) | Not confirmed | Don't give it the folder |

Where forms don't work, reading and draft editing still do, and [the rest is refused](#what-asks-you-first).
The agent docs were read on 27 December 2026. These tools change often.

Every agent runs the same thing: `node` with `bin.js`, both as full paths. This prints yours:

```sh
printf '%s\n' "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"
```

The full path to `node` matters if you use nvm. After switching Node versions, update the path in your agent's config.

After connecting, start the agent and ask: "List my apps in App Store Connect."

#### Claude Code

```sh
claude mcp add --scope user appstoreconnect -- "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"
```

To change the Node path later, run `claude mcp remove --scope user appstoreconnect` and add it again.

Then stop Claude from reading the key. Add this to `~/.claude/settings.json`, merging it with any `permissions` you already have:

```json
{
  "permissions": {
    "deny": [
      "Read(~/.config/appstoreconnect-mcp/**)",
      "Edit(~/.config/appstoreconnect-mcp/**)"
    ]
  }
}
```

This blocks Claude Code's file tools and common commands such as `cat`. It does not block a script that opens the file itself, so it lowers the risk without removing it ([permission rules](https://code.claude.com/docs/en/permissions)).

#### Codex CLI

```sh
codex mcp add appstoreconnect -- "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"
```

Then edit `~/.codex/config.toml`. In the `[mcp_servers.appstoreconnect]` table that the command wrote, add this line. Codex stops a tool after 60 seconds by default, which can be too short for an upload:

```toml
tool_timeout_sec = 600
```

To keep Codex away from the key, put these two lines **at the top of the file**, above the first `[table]`:

```toml
default_permissions = "appstore-safe"
approvals_reviewer = "user"
```

and these tables anywhere below:

```toml
[permissions.appstore-safe]
extends = ":workspace"

[permissions.appstore-safe.filesystem]
"~/.config/appstoreconnect-mcp" = "deny"
```

- Remove any `sandbox_mode` setting. Codex ignores `default_permissions` when one is set, or when you pass `--sandbox`.
- `approvals_reviewer = "user"` keeps the forms with you. With `auto_review`, Codex consults its automatic reviewer about them too.
- With `approval_policy = "never"`, or a granular policy with `mcp_elicitations = false`, Codex declines every form itself. The tool then says the person said no, though you were never asked.

See Codex's [MCP](https://developers.openai.com/codex/mcp) and [permissions](https://developers.openai.com/codex/permissions) docs.

#### Cursor / Grok Build

Cursor is now called Grok Build. Add this to `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "appstoreconnect": {
      "type": "stdio",
      "command": "/FULL/PATH/TO/node",
      "args": ["/FULL/PATH/TO/app-console-mcp/packages/appstoreconnect/bin.js"]
    }
  }
}
```

To make the agent ask before it reads the key, set Settings → Agents → Approvals & Execution → **Read Access** to **Workspace** (version 3.23 or later). This does not apply in **Run Everything** mode, so don't use that mode with this server ([MCP](https://docs.grok.com/build/agents-window/mcp) and [run modes](https://docs.grok.com/build/agents-window/agent/security/run-modes) docs).

For the `grok` terminal tool, run `grok mcp add appstoreconnect -- "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"`. We found no documented way to block the key folder there.

#### VS Code and Copilot CLI

Add this to `~/.copilot/mcp-config.json`:

```json
{
  "mcpServers": {
    "appstoreconnect": {
      "type": "stdio",
      "command": "/FULL/PATH/TO/node",
      "args": ["/FULL/PATH/TO/app-console-mcp/packages/appstoreconnect/bin.js"],
      "tools": ["*"]
    }
  }
}
```

We found no documented way to block the key folder. Keep manual permissions on, not **Allow all** ([MCP docs](https://code.visualstudio.com/docs/agent-customization/mcp-servers)).

#### Antigravity CLI

```sh
agy mcp add appstoreconnect -- "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"
```

In `~/.gemini/config/mcp_config.json`, add `"timeoutSeconds": 600` to the `appstoreconnect` entry so that uploads aren't cut off at the default 180 seconds.

To deny reading the key, add this to `~/.gemini/antigravity-cli/settings.json`, with your user name:

```json
{
  "permissions": {
    "deny": ["read_file(/Users/YOU/.config/appstoreconnect-mcp)"]
  }
}
```

The docs don't say whether this also stops commands such as `cat` ([MCP](https://antigravity.google/docs/mcp/) and [permissions](https://antigravity.google/docs/permissions/) docs).

#### Gemini CLI

For Code Assist Standard or Enterprise and paid API keys. Free, Google AI Pro and Ultra accounts moved to Antigravity CLI.

```sh
gemini mcp add --scope user appstoreconnect "$(which node)" "$HOME/Desktop/wp/app-console-mcp/packages/appstoreconnect/bin.js"
```

Don't add `--trust`, which skips Gemini's tool confirmations ([MCP docs](https://github.com/google-gemini/gemini-cli/blob/main/docs/tools/mcp-server.md)).

#### Claude Desktop chat

The desktop app's **Code** tab uses the [Claude Code](#claude-code) setup. For the chat itself, add this to `~/Library/Application Support/Claude/claude_desktop_config.json` and restart the app:

```json
{
  "mcpServers": {
    "appstoreconnect": {
      "command": "/FULL/PATH/TO/node",
      "args": ["/FULL/PATH/TO/app-console-mcp/packages/appstoreconnect/bin.js"]
    }
  }
}
```

#### Any other agent

Add a stdio MCP server whose command is the full path to `node` and whose only argument is the full path to `bin.js`. It needs no environment variables and no login. To approve changes, the agent has to support MCP elicitation in form mode.

## Set up Apple Ads

Only the two keyword tools need this. Apple Ads has its own login, separate from your App Store Connect key.

- `search_popularity` lists the most searched App Store terms in a country, in one category or containing a word, scored 1 to 100.
- `keyword_suggestions` gives keyword ideas for one of your apps, scored 0 to 100, with a list for each starting word. Apple doesn't narrow these to a country, so languages are mixed.

1. In [Apple Ads](https://ads.apple.com), the account administrator opens Account Settings → User Management → Invite Users and gives the new user the **API Account Read Only** role.
2. Make a key pair. The last command prints the public key:

```sh
cd ~/.config/appstoreconnect-mcp
openssl ecparam -genkey -name prime256v1 -noout -out apple-ads-private-key.pem
chmod 600 apple-ads-private-key.pem
openssl ec -in apple-ads-private-key.pem -pubout
```

3. As that user, open Account Settings → API, paste the public key and save. Apple shows a client ID, a team ID and a key ID.
4. Save the three, replacing the values:

```sh
printf '{ "clientId": "YOUR-CLIENT-ID", "teamId": "YOUR-TEAM-ID", "keyId": "YOUR-KEY-ID" }\n' > ~/.config/appstoreconnect-mcp/apple-ads.json
```

Then restart your agent and ask: "What are the top search terms in Lifestyle in the US?"

The server finds your ad account by itself. If the user can see several, it lists them and you add `"adAccountId": 123456` to `apple-ads.json`.

These files sit in the same folder as your App Store Connect key, so whatever keeps your agent out of that folder covers them too. With the read-only role, the key can't change campaigns or spend money. See Apple's [login setup](https://developer.apple.com/documentation/apple-ads-platform-api/implementing-oauth-for-the-apple-ads-platform-api).

## What asks you first

| Happens at once | Opens a form |
| --- | --- |
| Reading anything | Giving a build to external testers, or changing notes they already see |
| Uploading a build | Changing promotional text on the live version |
| Creating or editing a draft version, its text and screenshots | Changing a version that is no longer a draft |
| Giving a build to internal testers | Submitting for review, withdrawing, releasing, phased release |
| | Publishing, replacing or removing a review reply |
| | Deleting screenshots |

If the app you're using can't show a form, those actions are refused. Forms are known to work in Claude Code in the terminal and in local sessions of the desktop app's Code tab.

Your agent's app draws the form and sends back the answer, and the server can't tell who filled it in. Turn off any hook or auto-approve mode that could answer for you.

## Tools

`list_apps`, `get_app_status`, `list_builds`, `upload_build`, `list_testflight_groups`, `add_build_to_group`, `create_version`, `update_version`, `submit_for_review`, `cancel_submission`, `release_version`, `set_phased_release`, `get_listing`, `update_listing`, `upload_screenshots`, `delete_screenshots`, `list_reviews`, `reply_to_review`, `delete_review_reply`, `search_popularity`, `keyword_suggestions`, `read_api`.

## Not yet checked against Apple

The tests use a fake App Store Connect. These need a run with your key:

- That the App Manager role covers every tool.
- That `upload_build` works with your .ipa. Apple's docs disagree on uploading this way. If it fails, use Apple's Transporter app.
- That each action behaves on your real apps as it does against the fake. Start with reading, then an internal TestFlight build.


Both keyword tools have run against real Apple Ads. It isn't confirmed that the read-only role is enough, or whether Apple wants a running campaign or a payment method on other accounts.

Of the agents above, only Claude Code is known to work with this server end to end.
