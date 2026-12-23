# antigravity-hindsight

Zero-patch Antigravity drop-in replacement plugin for [`@vectorize-io/hindsight-coding-agents`](https://www.npmjs.com/package/@vectorize-io/hindsight-coding-agents).

## Why this plugin exists

Official `@vectorize-io/hindsight-coding-agents` wires Antigravity via global `~/.gemini/config/mcp_config.json`, assuming CLI launch (`agy`) where `process.cwd()` equals the project folder.

In **Antigravity Desktop**, the global MCP process is spawned once from `/` (or the plugin directory):
- With `optInOnly: true`, the host default cwd fails the whitelist check and official `mcp-server.js` exposes **0 tools**.
- Even with `optInOnly: false`, it derives the wrong bank and cannot switch banks across workspaces.

`antigravity-hindsight` keeps **100% of upstream code untouched** (installed as a standard npm dependency) and adds a thin outer layer:
1. **`src/mcp-router.js`**: Exposes the exact upstream tool suite regardless of host launch cwd, and lazily spawns/caches one untouched upstream `dist/mcp-server.js` worker per workspace with `HINDSIGHT_MCP_PROJECT_CWD=<workspace>`.
2. **`hooks/pre-tool-use.js` & `hooks/pre-invocation.js`**: Capture Antigravity's authoritative session workspace (`workspacePaths[0] || cwd`) and bridge it per call to the MCP router (with fail-closed protection under ambiguity and zero cross-workspace leakage).
3. **Config hot-reload**: Editing `~/.hindsight/coding-agent.json` (e.g., adding a new repo to `optInPaths`) automatically recycles workers on the next tool call — no Antigravity restart required.
4. **Coexists with DSH & `agent-hindsight-digest`**: Only replaces Antigravity's official registration. DeepSeek Harness stays untouched, and `agent-hindsight-digest` continues handling decision-layer write-back (`retainSessions: false`).

## Migration & Multi-Client Rollout Guide

See **[ops/MIGRATION.md](./ops/MIGRATION.md)** for full macOS / Linux / Windows migration instructions, verification steps, coexistence checklist, and rollback commands.

## Quick Install (macOS / Linux)

```sh
git clone git@github.com:744855705/antigravity-hindsight.git ~/dsh-plugin/antigravity-hindsight
cd ~/dsh-plugin/antigravity-hindsight
npm install
npm run sync:upstream

# 1. Remove official Antigravity-only registration (keeps DSH and ~/.hindsight/coding-agent.json intact)
node ./node_modules/@vectorize-io/hindsight-coding-agents/dist/installer.js uninstall antigravity-cli

# 2. Mount this plugin into Antigravity global plugins
mkdir -p ~/.gemini/config/plugins
ln -sfn ~/dsh-plugin/antigravity-hindsight ~/.gemini/config/plugins/antigravity-hindsight

# 3. Verify
npm run check && npm test && node bin/doctor.js --cwd ~/your-workspace
```

## Updating Upstream Official Plugin

Because upstream code is never patched or forked, upgrading `@vectorize-io/hindsight-coding-agents` is a single script call:

```sh
# macOS / Linux
./ops/update-upstream.sh

# Cross-platform (macOS / Linux / Windows)
node ops/update-upstream.mjs
# or: npm run update:upstream
```

Supports `--dry-run` (check latest npm version without changing files), `<version>` (install a pinned release), and `--skip-test`.
