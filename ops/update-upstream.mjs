#!/usr/bin/env node
/**
 * Cross-platform upstream sync & upgrade script for `antigravity-hindsight`.
 *
 * Updates `@vectorize-io/hindsight-coding-agents` (zero upstream patches),
 * re-syncs bundled skills from the upgraded package, and runs syntax + unit
 * regression tests to verify compatibility before you commit or reload.
 *
 * Usage:
 *   node ops/update-upstream.mjs              # upgrade to latest published release
 *   node ops/update-upstream.mjs 0.11.0       # install a specific version
 *   node ops/update-upstream.mjs --dry-run    # check current vs latest version only
 *   node ops/update-upstream.mjs --skip-test  # skip running `npm test`
 */

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { UPSTREAM_PACKAGE, resolveUpstream } from "../src/upstream.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, "..")
const NPM_BIN = process.platform === "win32" ? "npm.cmd" : "npm"

function parseArgs(argv) {
  let targetVersion = "latest"
  let dryRun = false
  let skipTest = false

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--skip-test") {
      skipTest = true
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "Usage: node ops/update-upstream.mjs [version] [--dry-run] [--skip-test]",
          "",
          "Examples:",
          "  node ops/update-upstream.mjs            # upgrade upstream to @latest",
          "  node ops/update-upstream.mjs 0.11.0     # pin/install upstream@0.11.0",
          "  node ops/update-upstream.mjs --dry-run  # check available upstream version",
        ].join("\n")
      )
      process.exit(0)
    } else if (!arg.startsWith("-")) {
      targetVersion = arg
    } else {
      console.error(`Unknown option: ${arg}`)
      process.exit(2)
    }
  }

  return { targetVersion, dryRun, skipTest }
}

function run(cmd, args, { capture = false } = {}) {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: "utf8",
    shell: process.platform === "win32" && cmd.endsWith(".cmd"),
  })
  if (res.error) throw res.error
  return res
}

function readInstalledVersion() {
  try {
    return resolveUpstream().version
  } catch {
    try {
      const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"))
      return pkg.dependencies?.[UPSTREAM_PACKAGE] || "not installed"
    } catch {
      return "not installed"
    }
  }
}

function queryRegistryLatest() {
  const res = run(NPM_BIN, ["view", UPSTREAM_PACKAGE, "version"], { capture: true })
  if (res.status !== 0) return null
  return (res.stdout || "").trim() || null
}

function main() {
  const { targetVersion, dryRun, skipTest } = parseArgs(process.argv.slice(2))
  const before = readInstalledVersion()
  console.log(`[update-upstream] Repo: ${REPO_ROOT}`)
  console.log(`[update-upstream] Installed ${UPSTREAM_PACKAGE}: ${before}`)

  if (dryRun) {
    const latest = queryRegistryLatest()
    console.log(`[update-upstream] Latest on npm: ${latest ?? "(failed to query registry)"}`)
    if (latest && latest === before) {
      console.log("[update-upstream] Already up to date.")
    } else if (latest) {
      console.log(`[update-upstream] Update available: ${before} -> ${latest}`)
    }
    return
  }

  const spec = `${UPSTREAM_PACKAGE}@${targetVersion}`
  console.log(`[update-upstream] Step 1/3: installing ${spec} ...`)
  const installRes = run(NPM_BIN, ["install", "--save", spec])
  if (installRes.status !== 0) {
    console.error(`[update-upstream] npm install failed (exit ${installRes.status})`)
    process.exit(installRes.status ?? 1)
  }

  const after = readInstalledVersion()
  console.log(`[update-upstream] Version: ${before} -> ${after}`)

  console.log("[update-upstream] Step 2/3: syncing upstream skills and validating dist entries ...")
  const syncRes = run(process.execPath, [path.join(REPO_ROOT, "bin", "sync-upstream.js")])
  if (syncRes.status !== 0) {
    console.error("[update-upstream] Upstream skill/entrypoint verification failed.")
    console.error("  Rollback hint: git checkout -- package.json package-lock.json skills/ && npm install")
    process.exit(syncRes.status ?? 1)
  }

  console.log("[update-upstream] Step 3/3: running syntax checks" + (skipTest ? " ..." : " and tests ..."))
  const checkRes = run(NPM_BIN, ["run", "check"])
  if (checkRes.status !== 0) {
    console.error("[update-upstream] Syntax check failed.")
    process.exit(checkRes.status ?? 1)
  }

  if (!skipTest) {
    const testRes = run(NPM_BIN, ["test"])
    if (testRes.status !== 0) {
      console.error("[update-upstream] Compatibility tests failed against upgraded upstream.")
      console.error("  Rollback hint: git checkout -- package.json package-lock.json skills/ && npm install")
      process.exit(testRes.status ?? 1)
    }
  }

  console.log("")
  console.log(`[update-upstream] Done! ${UPSTREAM_PACKAGE}@${after} is synced and verified.`)
  console.log("[update-upstream] Next: start a new Antigravity session (or restart desktop app if MCP stays cached).")
}

main()
