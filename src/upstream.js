/**
 * Resolves the untouched upstream `@vectorize-io/hindsight-coding-agents` package
 * installed as a normal npm dependency, so upstream updates are a pure
 * `npm update` with zero patched vendor files.
 */

import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const UPSTREAM_PACKAGE = "@vectorize-io/hindsight-coding-agents"
export const HARNESS = "antigravity-cli"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
export const PLUGIN_ROOT = path.resolve(__dirname, "..")

const require = createRequire(import.meta.url)

export function resolveUpstreamRoot() {
  const override = process.env.ANTIGRAVITY_HINDSIGHT_UPSTREAM_DIR?.trim()
  if (override && existsSync(path.join(override, "package.json"))) {
    return path.resolve(override)
  }
  try {
    const pkgPath = require.resolve(`${UPSTREAM_PACKAGE}/package.json`)
    return path.dirname(pkgPath)
  } catch {
    const fallback = path.join(PLUGIN_ROOT, "node_modules", "@vectorize-io", "hindsight-coding-agents")
    if (existsSync(path.join(fallback, "package.json"))) return fallback
    throw new Error(
      `Cannot locate ${UPSTREAM_PACKAGE}. Run \`npm install\` inside ${PLUGIN_ROOT}.`
    )
  }
}

export function resolveUpstream() {
  const root = resolveUpstreamRoot()
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
  const distDir = path.join(root, "dist")
  const skillDir = path.join(root, "skill")

  const entries = {
    mcpServer: path.join(distDir, "mcp-server.js"),
    preInvocationHook: path.join(distDir, "antigravity-hook.js"),
    stopHook: path.join(distDir, "antigravity-stop-hook.js"),
    statusLine: path.join(distDir, "antigravity-statusline.js"),
  }

  for (const [label, file] of Object.entries(entries)) {
    if (!existsSync(file)) {
      throw new Error(
        `Upstream ${UPSTREAM_PACKAGE}@${pkg.version} is missing dist entry "${label}" at ${file}`
      )
    }
  }

  return {
    name: pkg.name || UPSTREAM_PACKAGE,
    version: pkg.version || "unknown",
    root,
    distDir,
    skillDir,
    entries,
  }
}
