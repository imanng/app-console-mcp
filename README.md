# app-console-mcp

Two local MCP servers for managing your apps from a coding agent such as Claude Code. Each runs on its own, with its own key.

| Server | Manages | Set up |
| --- | --- | --- |
| [App Store Connect](packages/appstoreconnect) | App Store releases, TestFlight, listings, reviews, keyword research | [README](packages/appstoreconnect/README.md) |
| [Google Play Console](packages/googleplayconsole) | Google Play releases, listings, reviews, keyword research | [README](packages/googleplayconsole/README.md) |

## Add to Claude Code

You need Node 22.18 or later. Set up the key first, as each README explains, then add the servers you want:

```sh
claude mcp add --scope user appstoreconnect -- npx -y @imanng/appstoreconnect-mcp
claude mcp add --scope user googleplayconsole -- npx -y @imanng/googleplayconsole-mcp
```

## Build and test

```sh
npm install
npm run check
```

The tests use fake APIs and don't touch your accounts.
`packages/shared` holds the form that both servers use before anything public or destructive.

## Releasing

GitHub Actions sends new versions to npm when you create a GitHub release, and you approve them there. A published version can't be replaced.

1. Raise the version: `npm version patch -w @imanng/appstoreconnect-mcp` or `npm version patch -w @imanng/googleplayconsole-mcp`. Put the same number in that package's `src/server.ts`.
2. Commit and push.
3. Create a release on GitHub. Only versions that aren't on npm yet are sent, after all tests pass.
4. On npmjs.com, open **Staged Packages** and approve them.

The workflow signs in with the `NPM_TOKEN` repository secret, a granular npm token with **Read and write (stage only)** permission.
