#!/usr/bin/env node
/**
 * Antigravity `PreInvocation` hook wrapper:
 * 1. Records the host-supplied workspace path for this conversation in the
 *    local workspace bridge (fallback if a host ever skips `PreToolUse` on MCP).
 * 2. Pipes the exact raw stdin payload to untouched upstream
 *    `@vectorize-io/hindsight-coding-agents/dist/antigravity-hook.js` and
 *    forwards its stdout/stderr/exit status verbatim.
 */

import { spawnSync } from "node:child_process"

import { resolveUpstream } from "../src/upstream.js"
import {
  antigravityEventCwd,
  antigravityEventWorkspaces,
  appendRouterLog,
  parseStdinJsonBuffer,
  readStdinBuffer,
  recordSessionWorkspace,
} from "../src/workspace-bridge.js"

const rawStdin = readStdinBuffer()
const ev = parseStdinJsonBuffer(rawStdin)
const workspaces = antigravityEventWorkspaces(ev)
const cwd = workspaces[0] || antigravityEventCwd(ev)

if (cwd) {
  recordSessionWorkspace({
    conversationId: ev.conversationId,
    cwd,
    workspaces,
    source: "pre-invocation",
  })
}

try {
  const upstream = resolveUpstream()
  const result = spawnSync(process.execPath, [upstream.entries.preInvocationHook], {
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
  appendRouterLog("ERROR", "pre-invocation upstream delegation failed", {
    error: error?.message ?? String(error),
  })
  process.stdout.write("{}\n")
  process.exit(0)
}
