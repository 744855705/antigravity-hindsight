/**
 * Host-verified workspace context bridge between Antigravity hooks
 * (`PreToolUse`, `PreInvocation`) and the global multi-workspace MCP router.
 *
 * Design:
 * - Each `PreToolUse` hook invocation writes its own immutable ticket file
 *   under `<dataDir>/tickets/` (atomic rename, lock-free under concurrency).
 * - `PreInvocation` updates per-conversation session records under
 *   `<dataDir>/sessions/` and `<dataDir>/active.json` as a fallback when
 *   a host skips `PreToolUse` on MCP tool calls.
 * - All state is local-only and never stores API tokens or secrets.
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"

import { PLUGIN_ROOT } from "./upstream.js"

const TICKET_PRUNE_AGE_MS = 60_000
const SESSION_PRUNE_AGE_MS = 24 * 60 * 60 * 1000
const MAX_SESSION_FILES = 100
const MAX_LOG_BYTES = 5 * 1024 * 1024

export const WORKSPACE_ARG_KEYS = ["workspace_cwd", "_workspace_cwd"]

export function bridgeDataDir() {
  return (
    process.env.ANTIGRAVITY_HINDSIGHT_DATA ||
    process.env.PLUGIN_DATA ||
    path.join(os.homedir(), ".hindsight", "antigravity-hindsight")
  )
}

function ticketsDir() {
  return path.join(bridgeDataDir(), "tickets")
}

function sessionsDir() {
  return path.join(bridgeDataDir(), "sessions")
}

function activeFile() {
  return path.join(bridgeDataDir(), "active.json")
}

export function routerLogFile() {
  return path.join(bridgeDataDir(), "router.log")
}

export function canonicalPath(input) {
  if (typeof input !== "string") return undefined
  let trimmed = input.trim()
  if (!trimmed) return undefined
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    trimmed = path.join(os.homedir(), trimmed.slice(1))
  }
  const resolved = path.resolve(trimmed)
  let real = resolved
  try {
    real = realpathSync(resolved)
  } catch {
    /* keep resolved path if directory does not exist yet */
  }
  const root = path.parse(real).root
  return real === root ? real : real.replace(/[\\/]+$/, "")
}

export function isFilesystemRoot(dir) {
  const norm = canonicalPath(dir)
  if (!norm) return true
  return norm === path.parse(norm).root
}

export function isHostDefaultCwd(dir, pluginRoot = PLUGIN_ROOT) {
  const norm = canonicalPath(dir)
  if (!norm) return true
  if (norm === path.parse(norm).root) return true
  const blocked = [
    canonicalPath(pluginRoot),
    canonicalPath(path.join(os.homedir(), ".gemini", "config")),
    canonicalPath(path.join(os.homedir(), ".gemini", "config", "plugins", "antigravity-hindsight")),
  ].filter(Boolean)
  if (blocked.includes(norm)) return true
  if (process.platform === "darwin" && norm.startsWith("/Applications/")) return true
  if (process.platform === "win32") {
    const lower = norm.toLowerCase()
    if (
      lower.startsWith("c:\\program files") ||
      lower.includes("\\appdata\\local\\programs\\") ||
      lower.startsWith("c:\\windows\\system32")
    ) {
      return true
    }
  }
  return false
}

export function antigravityEventWorkspaces(ev) {
  const found = []
  if (Array.isArray(ev?.workspacePaths)) {
    for (const candidate of ev.workspacePaths) {
      const norm = canonicalPath(candidate)
      if (norm && !isFilesystemRoot(norm) && !found.includes(norm)) found.push(norm)
    }
  }
  if (found.length === 0 && typeof ev?.cwd === "string") {
    const norm = canonicalPath(ev.cwd)
    if (norm && !isFilesystemRoot(norm)) found.push(norm)
  }
  return found
}

export function antigravityEventCwd(ev) {
  const all = antigravityEventWorkspaces(ev)
  if (all.length > 0) return all[0]
  if (typeof ev?.cwd === "string" && ev.cwd.trim()) return ev.cwd.trim()
  return undefined
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 })
  renameSync(tmp, filePath)
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"))
    return parsed && typeof parsed === "object" ? parsed : undefined
  } catch {
    return undefined
  }
}

export function appendRouterLog(level, message, meta) {
  if (level === "DEBUG" && !process.env.ANTIGRAVITY_HINDSIGHT_DEBUG) return
  try {
    const file = routerLogFile()
    mkdirSync(path.dirname(file), { recursive: true })
    try {
      if (existsSync(file) && statSync(file).size > MAX_LOG_BYTES) {
        renameSync(file, `${file}.1`)
      }
    } catch {
      /* ignore rotation failure */
    }
    const suffix = meta ? ` ${JSON.stringify(meta)}` : ""
    appendFileSync(file, `${new Date().toISOString()} ${level} ${message}${suffix}\n`, {
      mode: 0o600,
    })
  } catch {
    /* logging must never break tool calls */
  }
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep)
  if (value && typeof value === "object") {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      out[key] = sortDeep(value[key])
    }
    return out
  }
  return value
}

export function stripWorkspaceArgs(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {}
  const cleaned = {}
  for (const [k, v] of Object.entries(args)) {
    if (WORKSPACE_ARG_KEYS.includes(k)) continue
    cleaned[k] = v
  }
  return cleaned
}

export function extractExplicitWorkspaceArg(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined
  for (const key of WORKSPACE_ARG_KEYS) {
    const val = args[key]
    if (typeof val === "string" && val.trim()) return val.trim()
  }
  return undefined
}

export function canonicalArgsKey(args) {
  return JSON.stringify(sortDeep(stripWorkspaceArgs(args)))
}

function parseMaybeJsonObject(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) return value
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch {
      /* ignore */
    }
  }
  return {}
}

/**
 * Normalizes an Antigravity `PreToolUse` toolCall into a Hindsight tool match.
 *
 * Supports all host naming conventions:
 * - `hindsight_search_pages`
 * - `mcp_hindsight_hindsight_search_pages` / `mcp__hindsight__hindsight_search_pages`
 * - `mcp_tool` with nested `{ serverName, toolName, arguments }`
 */
function extractHindsightToolName(raw) {
  if (typeof raw !== "string") return undefined
  const name = raw.trim()
  const idx = name.toLowerCase().lastIndexOf("hindsight_")
  if (idx === -1) return undefined
  if (idx > 0 && /[a-z0-9]/i.test(name[idx - 1])) return undefined
  const tail = name.slice(idx)
  return /^hindsight_[a-z][a-z0-9_]*$/i.test(tail) ? tail : undefined
}

export function normalizeHindsightToolCall(rawName, rawArgs) {
  if (typeof rawName !== "string" || !rawName.trim()) return null
  const name = rawName.trim()
  const argsObj = parseMaybeJsonObject(rawArgs)

  const direct = extractHindsightToolName(name)
  if (direct) {
    return { toolName: direct, innerArgs: argsObj }
  }

  if (name === "call_mcp_tool" || name === "mcp_tool" || name.startsWith("mcp_")) {
    const innerTool =
      argsObj.ToolName ?? argsObj.toolName ?? argsObj.tool_name ?? argsObj.tool ?? argsObj.name ?? ""
    const serverName =
      argsObj.ServerName ?? argsObj.serverName ?? argsObj.server_name ?? argsObj.server ?? ""
    const innerArgs = parseMaybeJsonObject(
      argsObj.Arguments ?? argsObj.arguments ?? argsObj.args ?? argsObj.input ?? argsObj.params ?? {}
    )

    const nested = extractHindsightToolName(innerTool)
    if (nested) return { toolName: nested, innerArgs }
    if (typeof serverName === "string" && serverName.toLowerCase().includes("hindsight")) {
      return { toolName: "*", innerArgs }
    }
    if ((name === "call_mcp_tool" || name === "mcp_tool") && !innerTool && !serverName) {
      return { toolName: "*", innerArgs: argsObj }
    }
  }

  return null
}

// ---------------------------------------------------------------------------
// PreToolUse ticket queue (one immutable file per call, lock-free)
// ---------------------------------------------------------------------------

export function writeCallTicket({
  toolName,
  args,
  cwd,
  workspaces,
  conversationId,
  toolCallId,
  rawToolName,
  now = Date.now(),
}) {
  const normCwd = canonicalPath(cwd)
  if (!normCwd) return undefined
  const normWorkspaces = Array.isArray(workspaces)
    ? [...new Set(workspaces.map(canonicalPath).filter((w) => w && !isFilesystemRoot(w)))]
    : [normCwd]
  const dir = ticketsDir()
  const rand = Math.random().toString(36).slice(2, 10)
  const file = path.join(dir, `${String(now).padStart(15, "0")}-${process.pid}-${rand}.json`)
  const ticket = {
    version: 1,
    ts: now,
    toolName: toolName || "*",
    argsKey: canonicalArgsKey(args),
    cwd: normCwd,
    workspaces: normWorkspaces,
    conversationId: typeof conversationId === "string" ? conversationId : undefined,
    toolCallId: typeof toolCallId === "string" ? toolCallId : undefined,
    rawToolName: typeof rawToolName === "string" ? rawToolName : undefined,
  }
  writeJsonAtomic(file, ticket)
  pruneTickets(now)
  return ticket
}

function pruneTickets(now = Date.now()) {
  const dir = ticketsDir()
  if (!existsSync(dir)) return
  let files
  try {
    files = readdirSync(dir)
  } catch {
    return
  }
  for (const name of files) {
    if (!name.endsWith(".json")) continue
    const full = path.join(dir, name)
    const entry = readJsonSafe(full)
    if (!entry || typeof entry.ts !== "number" || now - entry.ts > TICKET_PRUNE_AGE_MS) {
      try {
        unlinkSync(full)
      } catch {
        /* already removed */
      }
    }
  }
}

function tryConsumeFile(file) {
  try {
    unlinkSync(file)
    return true
  } catch {
    return false
  }
}

export function consumeCallTicket(
  toolName,
  args,
  { now = Date.now(), exactMaxAgeMs = 30_000, toolMaxAgeMs = 10_000, wildcardMaxAgeMs = 5_000 } = {}
) {
  const dir = ticketsDir()
  if (!existsSync(dir)) return undefined
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json")).sort()
  } catch {
    return undefined
  }

  const live = []
  for (const name of names) {
    const full = path.join(dir, name)
    const entry = readJsonSafe(full)
    if (!entry || typeof entry.ts !== "number" || !entry.cwd) {
      tryConsumeFile(full)
      continue
    }
    const age = now - entry.ts
    if (age > TICKET_PRUNE_AGE_MS) {
      tryConsumeFile(full)
      continue
    }
    live.push({ file: full, entry, age })
  }

  const targetKey = canonicalArgsKey(args)

  // Tier 1: exact (toolName + canonical args) match — FIFO
  for (const item of live) {
    if (
      item.age <= exactMaxAgeMs &&
      item.entry.toolName === toolName &&
      item.entry.argsKey === targetKey
    ) {
      if (tryConsumeFile(item.file)) {
        return {
          cwd: item.entry.cwd,
          workspaces: Array.isArray(item.entry.workspaces) ? item.entry.workspaces : [item.entry.cwd],
          conversationId: item.entry.conversationId,
          matchedBy: "pre-tool-ticket-exact",
          ageMs: item.age,
        }
      }
    }
  }

  // Tier 2: same toolName within short window (tolerates minor host arg reformatting)
  for (const item of live) {
    if (item.age <= toolMaxAgeMs && item.entry.toolName === toolName) {
      if (tryConsumeFile(item.file)) {
        return {
          cwd: item.entry.cwd,
          workspaces: Array.isArray(item.entry.workspaces) ? item.entry.workspaces : [item.entry.cwd],
          conversationId: item.entry.conversationId,
          matchedBy: "pre-tool-ticket-tool",
          ageMs: item.age,
        }
      }
    }
  }

  // Tier 3: wildcard opaque `mcp_tool` ticket within tight window
  for (const item of live) {
    if (item.age <= wildcardMaxAgeMs && item.entry.toolName === "*") {
      if (tryConsumeFile(item.file)) {
        return {
          cwd: item.entry.cwd,
          workspaces: Array.isArray(item.entry.workspaces) ? item.entry.workspaces : [item.entry.cwd],
          conversationId: item.entry.conversationId,
          matchedBy: "pre-tool-ticket-wildcard",
          ageMs: item.age,
        }
      }
    }
  }

  return undefined
}

// ---------------------------------------------------------------------------
// PreInvocation session workspace tracking (fallback when PreToolUse skipped)
// ---------------------------------------------------------------------------

function safeSessionName(conversationId) {
  return `${encodeURIComponent(String(conversationId)).replace(/%/g, "_")}.json`
}

export function recordSessionWorkspace({
  conversationId,
  cwd,
  workspaces,
  source = "pre-invocation",
  now = Date.now(),
}) {
  const normCwd = canonicalPath(cwd)
  if (!normCwd || isFilesystemRoot(normCwd)) return
  const normWorkspaces = Array.isArray(workspaces)
    ? [...new Set(workspaces.map(canonicalPath).filter((w) => w && !isFilesystemRoot(w)))]
    : [normCwd]
  const record = {
    version: 1,
    conversationId: typeof conversationId === "string" && conversationId ? conversationId : "default",
    cwd: normCwd,
    workspaces: normWorkspaces.length ? normWorkspaces : [normCwd],
    source,
    ts: now,
  }
  try {
    writeJsonAtomic(path.join(sessionsDir(), safeSessionName(record.conversationId)), record)
    writeJsonAtomic(activeFile(), record)
    pruneSessions(now)
  } catch (error) {
    appendRouterLog("WARN", "failed to record session workspace", {
      error: error?.message ?? String(error),
    })
  }
}

function pruneSessions(now = Date.now()) {
  const dir = sessionsDir()
  if (!existsSync(dir)) return
  let names
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"))
  } catch {
    return
  }
  const items = []
  for (const name of names) {
    const full = path.join(dir, name)
    const entry = readJsonSafe(full)
    if (!entry || typeof entry.ts !== "number" || now - entry.ts > SESSION_PRUNE_AGE_MS) {
      tryConsumeFile(full)
      continue
    }
    items.push({ full, ts: entry.ts })
  }
  if (items.length > MAX_SESSION_FILES) {
    items.sort((a, b) => b.ts - a.ts)
    for (const stale of items.slice(MAX_SESSION_FILES)) {
      tryConsumeFile(stale.full)
    }
  }
}

export function resolveFromActiveSessions({
  now = Date.now(),
  activeWindowMs = 120_000,
  ambiguityWindowMs = 15_000,
  pluginRoot = PLUGIN_ROOT,
} = {}) {
  const dir = sessionsDir()
  const recent = []
  if (existsSync(dir)) {
    let names = []
    try {
      names = readdirSync(dir).filter((n) => n.endsWith(".json"))
    } catch {
      names = []
    }
    for (const name of names) {
      const entry = readJsonSafe(path.join(dir, name))
      if (!entry || typeof entry.ts !== "number" || typeof entry.cwd !== "string") continue
      const age = now - entry.ts
      if (age < 0 || age > activeWindowMs) continue
      if (isFilesystemRoot(entry.cwd)) continue
      recent.push({ ...entry, age })
    }
  }

  recent.sort((a, b) => b.ts - a.ts)

  const hot = recent.filter((item) => item.age <= ambiguityWindowMs)
  const hotWorkspaces = [...new Set(hot.map((item) => item.cwd))]

  if (hotWorkspaces.length === 1) {
    return {
      status: "resolved",
      cwd: hotWorkspaces[0],
      workspaces: Array.isArray(hot[0].workspaces) ? hot[0].workspaces : [hotWorkspaces[0]],
      conversationId: hot[0].conversationId,
      source: "pre-invocation-single",
      ageMs: hot[0].age,
    }
  }

  if (hotWorkspaces.length > 1) {
    return {
      status: "ambiguous",
      workspaces: hotWorkspaces,
    }
  }

  if (recent.length > 0) {
    return {
      status: "resolved",
      cwd: recent[0].cwd,
      workspaces: Array.isArray(recent[0].workspaces) ? recent[0].workspaces : [recent[0].cwd],
      conversationId: recent[0].conversationId,
      source: "pre-invocation-recent",
      ageMs: recent[0].age,
    }
  }

  const active = readJsonSafe(activeFile())
  if (
    active &&
    typeof active.ts === "number" &&
    typeof active.cwd === "string" &&
    now - active.ts <= activeWindowMs &&
    !isFilesystemRoot(active.cwd)
  ) {
    return {
      status: "resolved",
      cwd: active.cwd,
      workspaces: Array.isArray(active.workspaces) ? active.workspaces : [active.cwd],
      conversationId: active.conversationId,
      source: "pre-invocation-active",
      ageMs: now - active.ts,
    }
  }

  return { status: "none" }
}

export function readStdinBuffer() {
  try {
    return readFileSync(0)
  } catch {
    return Buffer.alloc(0)
  }
}

export function parseStdinJsonBuffer(buf) {
  try {
    const text = buf.toString("utf8").replace(/^\uFEFF/, "").trim()
    if (!text) return {}
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}
