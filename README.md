# app-console-mcp

Two local MCP servers for managing your apps from a coding agent such as Claude Code. Each runs on its own, with its own key.

| Server | Manages | Set up |
| --- | --- | --- |
| [App Store Connect](packages/appstoreconnect) | App Store releases, TestFlight, listings, reviews, keyword research | [README](packages/appstoreconnect/README.md) |
| [Google Play Console](packages/googleplayconsole) | Google Play releases, listings, reviews | [README](packages/googleplayconsole/README.md) |

`packages/shared` holds the form that both use before anything public or destructive.

## Build and test

```sh
npm install
npm run check
```

You need Node 22.18 or later. The tests use fake APIs and don't touch your accounts.
