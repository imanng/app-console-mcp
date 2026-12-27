# app-console-mcp

Two local MCP servers for managing your apps from a coding agent such as Claude Code. Each runs on its own, with its own key.

| Server | Manages | Set up |
| --- | --- | --- |
| [App Store Connect](packages/appstoreconnect) | App Store releases, TestFlight, listings, reviews, keyword research | [README](packages/appstoreconnect/README.md) |
| [Google Play Console](packages/googleplayconsole) | Google Play releases, listings, reviews | [README](packages/googleplayconsole/README.md) |

## Add to Claude Code

You need Node 22.18 or later. Set up the key first, as each README explains, then add the servers you want:

```sh
claude mcp add --scope user appstoreconnect -- npx -y appstoreconnect-mcp
claude mcp add --scope user googleplayconsole -- npx -y googleplayconsole-mcp
```

## Build and test

```sh
npm install
npm run check
```

The tests use fake APIs and don't touch your accounts.
`packages/shared` holds the form that both servers use before anything public or destructive.

## Releasing

Raise `version` in the package's `package.json` and in its `src/server.ts`, commit, then publish. A published version can't be replaced.

```sh
npm login
npm publish -w appstoreconnect-mcp
npm publish -w googleplayconsole-mcp
```

Each publish runs that package's tests first.
