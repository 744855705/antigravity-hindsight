#!/usr/bin/env node
/**
 * Antigravity `Stop` hook wrapper:
 * Delegates verbatim to untouched upstream
 * `@vectorize-io/hindsight-coding-agents/dist/antigravity-stop-hook.js`.
 */

import { spawnSync } from "node:child_process"

import { resolveUpstream } from "../src/upstream.js"
import { appendRouterLog, readStdinBuffer } from "../src/workspace-bridge.js"

const rawStdin = readStdinBuffer()

try {
  const upstream = resolveUpstream()
  const result = spawnSync(process.execPath, [upstream.entries.stopHook], {
    input: rawStdin,
    stdio: ["pipe", "pipe", "pipe"],
    env: process.env,
  })
  if (result.stderr && result.stderr.length) {
    process.stderr.write(result.stderr)
  }
  if (result.stdout && result.stdout.length) {
    process.stdout.write(result.stdout)
  } else {
    process.stdout.write("{}\n")
  }
  process.exit(typeof result.status === "number" ? result.status : 0)
} catch (error) {
  appendRouterLog("ERROR", "stop upstream delegation failed", {
    error: error?.message ?? String(error),
  })
  process.stdout.write("{}\n")
  process.exit(0)
}
