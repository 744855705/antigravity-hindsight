#!/usr/bin/env node
/**
 * Multi-workspace MCP router wrapping the untouched upstream
 * `@vectorize-io/hindsight-coding-agents/dist/mcp-server.js`.
 *
 * Solves Antigravity Desktop's global `cwd = /` MCP launch:
 * 1. Discovers the exact official tool list & schemas at startup without
 *    hardcoding tool names or making network requests.
 * 2. Resolves each tool call's true workspace via:
 *      env override > PreToolUse host ticket > explicit workspace_cwd arg >
 *      MCP roots/list > PreInvocation single-active session > CLI process.cwd()
 *    and fails closed (never silently queries `/`).
 * 3. Lazily spawns and caches one official `mcp-server.js` child per workspace
 *    with `HINDSIGHT_MCP_PROJECT_CWD=<workspace>`, so whitelist (`optInOnly`,
 *    `optInPaths`, `requireGitRepo`, `mapPathToBank`) and `bankId` derivation
 *    are enforced 100% by official upstream code.
 * 4. Automatically invalidates cached workers when `~/.hindsight/coding-agent.json`
 *    changes on disk (no Antigravity restart needed after editing `optInPaths`).
 */

import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

import { HARNESS, PLUGIN_ROOT, resolveUpstream } from "./upstream.js"
import {
  appendRouterLog,
  bridgeDataDir,
  canonicalPath,
  consumeCallTicket,
  extractExplicitWorkspaceArg,
  isFilesystemRoot,
  isHostDefaultCwd,
  resolveFromActiveSessions,
  stripWorkspaceArgs,
} from "./workspace-bridge.js"

const DEFAULT_MAX_WORKERS = 6
const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000
const REAP_INTERVAL_MS = 60 * 1000
const REFLECT_TIMEOUT_MS = 360_000
const DEFAULT_TOOL_TIMEOUT_MS = 120_000
const RECALL_FALLBACK_TIMEOUT_MS = 20_000
const PAGE_FALLBACK_TIMEOUT_MS = 15_000
const ROOTS_TIMEOUT_MS = 2_000

const TRANSIENT_REFLECT_ERROR_RE =
  /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|fetch failed|other side closed|socket|timed out|-> 50[234]|reflect 50[234]|model_unavailable/i

const WORKSPACE_CWD_SCHEMA = {
  type: "string",
  description:
    "Optional absolute path of the workspace directory to query. Defaults to the session's primary workspace; pass explicitly in multi-workspace sessions to query another open repository (still subject to ~/.hindsight/coding-agent.json optInPaths whitelist).",
}

const SCHEMA_FIELDS = [
  "writeTools",
  "autoInject",
  "autoReflect",
  "toolGuideExtra",
  "toolGuideMoments",
  "reflectIncludeSources",
]

export function sharedConfigPath() {
  return process.env.HINDSIGHT_CONFIG || path.join(os.homedir(), ".hindsight", "coding-agent.json")
}

export function configSignature(filePath = sharedConfigPath()) {
  try {
    const st = statSync(filePath)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return "missing"
  }
}

function readSchemaConfigFields(configFile, harness) {
  let raw = {}
  try {
    const parsed = JSON.parse(readFileSync(configFile, "utf8"))
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed
  } catch {
    /* missing or invalid config -> use upstream defaults */
  }
  const perHarness =
    raw.harnesses && typeof raw.harnesses[harness] === "object" ? raw.harnesses[harness] : {}
  const merged = { ...raw, ...perHarness }
  const out = {}
  for (const key of SCHEMA_FIELDS) {
    if (merged[key] !== undefined) out[key] = merged[key]
  }
  return out
}

function enrichToolSchema(tool) {
  const baseSchema =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? tool.inputSchema
      : { type: "object", properties: {} }
  const props =
    baseSchema.properties && typeof baseSchema.properties === "object"
      ? { ...baseSchema.properties }
      : {}
  if (!("workspace_cwd" in props)) {
    props.workspace_cwd = WORKSPACE_CWD_SCHEMA
  }
  return {
    ...tool,
    inputSchema: {
      ...baseSchema,
      type: baseSchema.type || "object",
      properties: props,
    },
  }
}

async function spawnUpstreamClient({ upstream, harness, cwd, envOverrides = {}, label }) {
  const env = {
    ...process.env,
    HINDSIGHT_MCP_HARNESS: harness,
    ...(cwd ? { HINDSIGHT_MCP_PROJECT_CWD: cwd } : {}),
    ...envOverrides,
  }
  const spawnCwd = cwd && existsSync(cwd) ? cwd : PLUGIN_ROOT
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [upstream.entries.mcpServer],
    cwd: spawnCwd,
    env,
    stderr: "pipe",
  })

  const stderrLines = []
  if (transport.stderr) {
    transport.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8").trim()
      if (text) {
        stderrLines.push(text)
        if (stderrLines.length > 20) stderrLines.shift()
        appendRouterLog("DEBUG", `upstream[${label}] stderr`, { text: text.slice(0, 500) })
      }
    })
  }

  const client = new Client(
    { name: "antigravity-hindsight-router", version: "0.1.0" },
    { capabilities: {} }
  )

  try {
    await client.connect(transport)
    return { client, transport, stderrLines }
  } catch (error) {
    try {
      await transport.close()
    } catch {
      /* ignore */
    }
    const detail = stderrLines.length ? ` (stderr: ${stderrLines.join(" | ").slice(0, 400)})` : ""
    throw new Error(`Failed to start upstream Hindsight MCP [${label}]: ${error?.message ?? error}${detail}`)
  }
}

export async function discoverOfficialToolTemplates({ upstream, harness = HARNESS, configFile = sharedConfigPath() }) {
  const schemaFields = readSchemaConfigFields(configFile, harness)
  const tmpFile = path.join(
    os.tmpdir(),
    `antigravity-hindsight-schema-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`
  )
  const templateCfg = {
    serverMode: "self-hosted",
    apiUrl: "http://127.0.0.1:1",
    optInOnly: false,
    requireGitRepo: false,
    disabled: false,
    ...schemaFields,
  }
  writeFileSync(tmpFile, `${JSON.stringify(templateCfg, null, 2)}\n`, { mode: 0o600 })

  let handle
  try {
    handle = await spawnUpstreamClient({
      upstream,
      harness,
      cwd: PLUGIN_ROOT,
      envOverrides: {
        HINDSIGHT_CONFIG: tmpFile,
      },
      label: "schema-discovery",
    })
    const res = await handle.client.listTools()
    const rawTools = Array.isArray(res?.tools) ? res.tools : []
    return rawTools.map(enrichToolSchema)
  } finally {
    if (handle) {
      try {
        await handle.client.close()
      } catch {
        /* ignore */
      }
    }
    try {
      unlinkSync(tmpFile)
    } catch {
      /* ignore */
    }
  }
}

export class WorkspacePool {
  constructor({
    upstream,
    harness = HARNESS,
    configFile = sharedConfigPath(),
    maxWorkers = Number(process.env.ANTIGRAVITY_HINDSIGHT_MAX_WORKERS) || DEFAULT_MAX_WORKERS,
    idleTtlMs = Number(process.env.ANTIGRAVITY_HINDSIGHT_IDLE_TTL_MS) || DEFAULT_IDLE_TTL_MS,
  }) {
    this.upstream = upstream
    this.harness = harness
    this.configFile = configFile
    this.maxWorkers = Math.max(1, maxWorkers)
    this.idleTtlMs = Math.max(10_000, idleTtlMs)
    this.workers = new Map()
    this.inFlight = new Map()
    this.reapTimer = setInterval(() => void this.reapIdle(), REAP_INTERVAL_MS)
    this.reapTimer.unref()
  }

  activeWorkerCount() {
    let count = 0
    for (const w of this.workers.values()) {
      if (!w.disabled && !w.closed) count += 1
    }
    return count
  }

  async getWorker(cwd) {
    const key = canonicalPath(cwd)
    if (!key) throw new Error("Invalid workspace path")
    const sig = configSignature(this.configFile)

    const existing = this.workers.get(key)
    if (existing && existing.sig === sig && !existing.closed) {
      existing.lastUsedAt = Date.now()
      return existing
    }

    if (existing && (existing.sig !== sig || existing.closed)) {
      this.workers.delete(key)
      if (!existing.disabled && existing.client) {
        void existing.client.close().catch(() => {})
      }
    }

    const pending = this.inFlight.get(key)
    if (pending) return pending

    const startPromise = this.#createWorker(key, sig).finally(() => {
      this.inFlight.delete(key)
    })
    this.inFlight.set(key, startPromise)
    return startPromise
  }

  async #createWorker(cwd, sig) {
    await this.#evictIfNeeded(cwd)
    const defaultCfg = path.join(os.homedir(), ".hindsight", "coding-agent.json")
    const needsConfigEnv =
      Boolean(process.env.HINDSIGHT_CONFIG) ||
      (this.configFile && path.resolve(this.configFile) !== path.resolve(defaultCfg))
    const handle = await spawnUpstreamClient({
      upstream: this.upstream,
      harness: this.harness,
      cwd,
      envOverrides: {
        ...(needsConfigEnv ? { HINDSIGHT_CONFIG: this.configFile } : {}),
      },
      label: path.basename(cwd) || cwd,
    })

    const listed = await handle.client.listTools()
    const tools = Array.isArray(listed?.tools) ? listed.tools : []
    if (tools.length === 0) {
      try {
        await handle.client.close()
      } catch {
        /* ignore */
      }
      const disabledEntry = {
        cwd,
        sig,
        disabled: true,
        closed: false,
        lastUsedAt: Date.now(),
        toolNames: new Set(),
      }
      this.workers.set(cwd, disabledEntry)
      appendRouterLog("INFO", "workspace disabled by upstream config", { cwd })
      return disabledEntry
    }

    const entry = {
      cwd,
      sig,
      disabled: false,
      closed: false,
      lastUsedAt: Date.now(),
      client: handle.client,
      transport: handle.transport,
      toolNames: new Set(tools.map((t) => t.name)),
    }
    handle.transport.onclose = () => {
      entry.closed = true
    }
    handle.transport.onerror = () => {
      entry.closed = true
    }

    this.workers.set(cwd, entry)
    appendRouterLog("INFO", "upstream worker ready", {
      cwd,
      tools: tools.length,
      activePoolSize: this.activeWorkerCount(),
    })
    return entry
  }

  async #evictIfNeeded(incomingKey) {
    while (this.activeWorkerCount() >= this.maxWorkers) {
      let oldest
      for (const [k, w] of this.workers.entries()) {
        if (k === incomingKey || w.disabled || w.closed) continue
        if (!oldest || w.lastUsedAt < oldest.lastUsedAt) oldest = w
      }
      if (!oldest) break
      this.workers.delete(oldest.cwd)
      appendRouterLog("INFO", "evicting LRU upstream worker", { cwd: oldest.cwd })
      try {
        await oldest.client.close()
      } catch {
        /* ignore */
      }
    }
  }

  async reapIdle(now = Date.now()) {
    for (const [key, w] of this.workers.entries()) {
      if (now - w.lastUsedAt <= this.idleTtlMs) continue
      this.workers.delete(key)
      if (!w.disabled && w.client) {
        appendRouterLog("INFO", "reaping idle upstream worker", { cwd: key })
        try {
          await w.client.close()
        } catch {
          /* ignore */
        }
      }
    }
  }

  async closeAll() {
    clearInterval(this.reapTimer)
    const closings = []
    for (const w of this.workers.values()) {
      if (!w.disabled && w.client) {
        closings.push(w.client.close().catch(() => {}))
      }
    }
    this.workers.clear()
    await Promise.allSettled(closings)
  }
}

async function queryMcpRoots(server, pluginRoot) {
  try {
    const caps = server.getClientCapabilities?.()
    if (!caps?.roots) return undefined
    const result = await Promise.race([
      server.listRoots(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("roots timeout")), ROOTS_TIMEOUT_MS)),
    ])
    const roots = Array.isArray(result?.roots) ? result.roots : []
    const paths = []
    for (const root of roots) {
      if (typeof root?.uri !== "string" || !root.uri.startsWith("file://")) continue
      try {
        const fsPath = canonicalPath(fileURLToPath(root.uri))
        if (fsPath && !isHostDefaultCwd(fsPath, pluginRoot)) paths.push(fsPath)
      } catch {
        /* ignore malformed URI */
      }
    }
    const unique = [...new Set(paths)]
    return unique.length === 1 ? unique[0] : undefined
  } catch {
    return undefined
  }
}

export async function resolveCallWorkspace({
  toolName,
  rawArgs,
  server,
  pluginRoot = PLUGIN_ROOT,
  processCwd = process.cwd(),
  env = process.env,
}) {
  // Priority 1: Explicit env override (testing or pinned setup)
  const envOverride = env.HINDSIGHT_MCP_PROJECT_CWD?.trim()
  if (envOverride && !envOverride.includes("${")) {
    const norm = canonicalPath(envOverride)
    if (norm && !isFilesystemRoot(norm)) {
      return { status: "resolved", cwd: norm, source: "env-project-cwd" }
    }
  }

  // Consume any matching PreToolUse ticket now so it never leaks to a later call,
  // even when the caller explicitly passes `workspace_cwd` in a multi-workspace session.
  const ticket = consumeCallTicket(toolName, rawArgs)

  // Priority 2: Explicit `workspace_cwd` argument (allows switching repos inside multi-workspace
  // sessions, including when querying the plugin repository itself; upstream still enforces optInPaths).
  const explicit = extractExplicitWorkspaceArg(rawArgs)
  if (explicit) {
    const norm = canonicalPath(explicit)
    if (norm && !isFilesystemRoot(norm)) {
      return {
        status: "resolved",
        cwd: norm,
        source: "explicit-arg",
        sessionWorkspaces: ticket?.workspaces,
      }
    }
  }

  // Priority 3: Host-verified PreToolUse synchronous ticket (per-call authority)
  if (ticket?.cwd && !isFilesystemRoot(ticket.cwd)) {
    return {
      status: "resolved",
      cwd: ticket.cwd,
      source: ticket.matchedBy,
      conversationId: ticket.conversationId,
      sessionWorkspaces: ticket.workspaces,
    }
  }

  // Priority 4: MCP client roots/list (if supported and unambiguous)
  if (server) {
    const rootPath = await queryMcpRoots(server, pluginRoot)
    if (rootPath) {
      return { status: "resolved", cwd: rootPath, source: "mcp-roots" }
    }
  }

  // Priority 5: PreInvocation recorded active session workspace
  const fromSession = resolveFromActiveSessions({ pluginRoot })
  if (fromSession.status === "resolved") {
    return {
      status: "resolved",
      cwd: fromSession.cwd,
      source: fromSession.source,
      conversationId: fromSession.conversationId,
      sessionWorkspaces: fromSession.workspaces,
    }
  }
  if (fromSession.status === "ambiguous") {
    return {
      status: "ambiguous",
      workspaces: fromSession.workspaces,
    }
  }

  // Priority 6: Native CLI process.cwd() when launched inside a real project
  // (only here do we reject pluginRoot / host default launch directories)
  if (!isHostDefaultCwd(processCwd, pluginRoot)) {
    const norm = canonicalPath(processCwd)
    if (norm) return { status: "resolved", cwd: norm, source: "process-cwd" }
  }

  // Priority 7: Fail closed — never silently query `/`
  return { status: "unresolved" }
}

export function compactPageDescription(text, maxChars = 160) {
  if (typeof text !== "string") return text
  let clean = text
    .replace(/\s*Scope this page to\b[\s\S]*$/i, "")
    .replace(/\s+/g, " ")
    .trim()
  if (!clean) clean = text.replace(/\s+/g, " ").trim()
  const sentenceEnd = clean.search(/[?？。.]\s+/)
  if (sentenceEnd > 20 && sentenceEnd + 1 <= maxChars) {
    return clean.slice(0, sentenceEnd + 1)
  }
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`
}

export function compactPageToolResult(toolName, toolResult) {
  if (process.env.ANTIGRAVITY_HINDSIGHT_COMPACT_DESCRIPTIONS === "0") return toolResult
  if (toolName !== "hindsight_list_pages" && toolName !== "hindsight_search_pages") return toolResult
  if (!toolResult || toolResult.isError || !Array.isArray(toolResult.content)) return toolResult
  const first = toolResult.content[0]
  if (!first || first.type !== "text" || typeof first.text !== "string") return toolResult
  try {
    const parsed = JSON.parse(first.text)
    if (!parsed || typeof parsed !== "object") return toolResult
    const list =
      toolName === "hindsight_list_pages"
        ? parsed.items
        : toolName === "hindsight_search_pages"
          ? parsed.pages
          : null
    if (!Array.isArray(list)) return toolResult
    let changed = false
    for (const item of list) {
      if (item && typeof item.description === "string") {
        const next = compactPageDescription(item.description)
        if (next !== item.description) {
          item.description = next
          changed = true
        }
      }
    }
    if (!changed) return toolResult
    return {
      ...toolResult,
      content: [
        { ...first, text: JSON.stringify(parsed, null, 2) },
        ...toolResult.content.slice(1),
      ],
    }
  } catch {
    return toolResult
  }
}

function readJsonOrEmpty(filePath) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"))
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function resolveFallbackAuth(configFile, harness, cwd, bankId) {
  const raw = readJsonOrEmpty(configFile)
  const layers = [raw]
  if (raw.harnesses && typeof raw.harnesses[harness] === "object") {
    layers.push(raw.harnesses[harness])
  }
  if (raw.paths && typeof raw.paths === "object" && cwd) {
    let best
    for (const [prefix, section] of Object.entries(raw.paths)) {
      const normPrefix = canonicalPath(prefix)
      if (!normPrefix || !section || typeof section !== "object") continue
      if (cwd === normPrefix || cwd.startsWith(`${normPrefix}${path.sep}`)) {
        if (!best || normPrefix.length > best.len) best = { len: normPrefix.length, section }
      }
    }
    if (best) layers.push(best.section)
  }
  if (raw.banks && typeof raw.banks[bankId] === "object") {
    layers.push(raw.banks[bankId])
  }

  let apiToken = process.env.HINDSIGHT_API_TOKEN?.trim() || undefined
  let apiHeaders = {}
  for (const layer of layers) {
    if (typeof layer.apiToken === "string" && layer.apiToken.trim()) {
      apiToken = layer.apiToken.trim()
    } else if (typeof layer.apiTokenEnv === "string" && layer.apiTokenEnv.trim()) {
      const fromEnv = process.env[layer.apiTokenEnv.trim()]?.trim()
      if (fromEnv) apiToken = fromEnv
    }
    if (layer.apiHeaders && typeof layer.apiHeaders === "object" && !Array.isArray(layer.apiHeaders)) {
      for (const [k, v] of Object.entries(layer.apiHeaders)) {
        if (typeof v === "string") apiHeaders[k] = v
      }
    }
  }
  return { apiToken, apiHeaders }
}

function extractResultErrorText(toolResult) {
  if (!toolResult || !toolResult.isError || !Array.isArray(toolResult.content)) return ""
  const text = toolResult.content
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
  try {
    const parsed = JSON.parse(text)
    if (typeof parsed?.error === "string") return parsed.error
  } catch {
    /* keep raw text */
  }
  return text
}

async function getWorkerBankMeta(worker) {
  if (worker.bankMeta) return worker.bankMeta
  if (!worker.toolNames.has("hindsight_diagnose")) return null
  try {
    const res = await worker.client.callTool(
      { name: "hindsight_diagnose", arguments: {} },
      undefined,
      { timeout: 10_000 }
    )
    const text = res?.content?.[0]?.text
    if (typeof text !== "string") return null
    const parsed = JSON.parse(text)
    if (parsed?.bank_id && parsed?.config?.api_url) {
      worker.bankMeta = {
        bankId: String(parsed.bank_id),
        apiUrl: String(parsed.config.api_url).replace(/\/+$/, ""),
      }
      return worker.bankMeta
    }
  } catch {
    /* ignore */
  }
  return null
}

async function tryReflectDegradedFallback({ worker, query, configFile, harness, reflectError }) {
  if (process.env.ANTIGRAVITY_HINDSIGHT_REFLECT_FALLBACK === "0") return null
  if (!query || typeof query !== "string") return null

  const meta = await getWorkerBankMeta(worker)
  if (!meta) return null

  const { apiToken, apiHeaders } = resolveFallbackAuth(configFile, harness, worker.cwd, meta.bankId)
  const headers = {
    "Content-Type": "application/json",
    "Accept-Encoding": "identity",
    ...apiHeaders,
    ...(apiToken ? { Authorization: `Bearer ${apiToken}` } : {}),
  }

  const recallPromise = (async () => {
    try {
      const resp = await fetch(
        `${meta.apiUrl}/v1/default/banks/${encodeURIComponent(meta.bankId)}/memories/recall`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            query: query.slice(0, 1000),
            types: ["observation", "experience", "world"],
            budget: "low",
            max_tokens: 2000,
            include: { entities: null },
          }),
          signal: AbortSignal.timeout(RECALL_FALLBACK_TIMEOUT_MS),
        }
      )
      if (!resp.ok) return { error: `recall HTTP ${resp.status}`, memories: [] }
      const json = await resp.json()
      const memories = (json?.results ?? [])
        .map((item) => ({
          ...(item.type ? { type: item.type } : {}),
          text: String(item.text ?? "").trim(),
          ...(item.proof_count ? { sources: item.proof_count } : {}),
        }))
        .filter((item) => item.text)
      return { memories }
    } catch (error) {
      return { error: error?.message ?? String(error), memories: [] }
    }
  })()

  const pagesPromise = (async () => {
    if (!worker.toolNames.has("hindsight_search_pages")) return []
    try {
      const pageRes = await worker.client.callTool(
        { name: "hindsight_search_pages", arguments: { query: query.slice(0, 500) } },
        undefined,
        { timeout: PAGE_FALLBACK_TIMEOUT_MS }
      )
      const compacted = compactPageToolResult("hindsight_search_pages", pageRes)
      const text = compacted?.content?.[0]?.text
      const parsed = typeof text === "string" ? JSON.parse(text) : null
      return Array.isArray(parsed?.pages) ? parsed.pages : []
    } catch {
      return []
    }
  })()

  const [recallOut, matchingPages] = await Promise.all([recallPromise, pagesPromise])
  if (recallOut.memories.length === 0 && matchingPages.length === 0) return null

  appendRouterLog("WARN", "hindsight_reflect failed transiently; returned recall+pages fallback", {
    bankId: meta.bankId,
    reflectError,
    recalled: recallOut.memories.length,
    pages: matchingPages.length,
  })

  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            degraded: true,
            reflect_error: reflectError,
            note: "Hindsight server /reflect failed transiently (e.g. 60s proxy reset or upstream LLM 503). Returned raw recalled memories and matching pages directly without server-side LLM synthesis; synthesize your answer from these records.",
            bank_id: meta.bankId,
            memories: recallOut.memories,
            ...(matchingPages.length ? { matching_pages: matchingPages } : {}),
            ...(recallOut.error ? { recall_error: recallOut.error } : {}),
          },
          null,
          2
        ),
      },
    ],
  }
}

function attachRouterDiagnostics(toolResult, routerMeta) {
  if (!toolResult || !Array.isArray(toolResult.content) || toolResult.isError) return toolResult
  const first = toolResult.content[0]
  if (!first || first.type !== "text" || typeof first.text !== "string") return toolResult
  try {
    const parsed = JSON.parse(first.text)
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      parsed._router = routerMeta
      return {
        ...toolResult,
        content: [
          { ...first, text: JSON.stringify(parsed, null, 2) },
          ...toolResult.content.slice(1),
        ],
      }
    }
  } catch {
    /* keep upstream response verbatim if non-JSON */
  }
  return toolResult
}

export function createRouterServer({
  upstream = resolveUpstream(),
  harness = process.env.HINDSIGHT_MCP_HARNESS?.trim() || HARNESS,
  configFile = sharedConfigPath(),
  pluginRoot = PLUGIN_ROOT,
} = {}) {
  const pool = new WorkspacePool({ upstream, harness, configFile })
  let cachedTemplates = null
  let cachedSig = null
  let templateInFlight = null

  async function getToolTemplates() {
    const sig = configSignature(configFile)
    if (cachedTemplates && cachedSig === sig) return cachedTemplates
    if (templateInFlight) return templateInFlight
    templateInFlight = discoverOfficialToolTemplates({ upstream, harness, configFile })
      .then((tools) => {
        cachedTemplates = tools
        cachedSig = sig
        return tools
      })
      .finally(() => {
        templateInFlight = null
      })
    return templateInFlight
  }

  const server = new Server(
    { name: "hindsight", version: `router-0.1.0+${upstream.version}` },
    { capabilities: { tools: { listChanged: false } } }
  )

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await getToolTemplates()
    return { tools }
  })

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params?.name
    const rawArgs = request.params?.arguments ?? {}
    const resolved = await resolveCallWorkspace({
      toolName,
      rawArgs,
      server,
      pluginRoot,
    })

    if (resolved.status === "ambiguous") {
      appendRouterLog("WARN", "ambiguous active workspaces; requesting explicit workspace_cwd", {
        toolName,
        workspaces: resolved.workspaces,
      })
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: "ambiguous_workspace",
                message:
                  "Multiple Antigravity workspaces were active simultaneously and no per-call PreToolUse ticket was present. Retry this tool call with `workspace_cwd` set to the exact absolute path of your current Active Workspace.",
                active_workspaces: resolved.workspaces,
              },
              null,
              2
            ),
          },
        ],
      }
    }

    if (resolved.status !== "resolved") {
      appendRouterLog("WARN", "could not resolve workspace for tool call", {
        toolName,
        processCwd: process.cwd(),
      })
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                error: "workspace_unresolved",
                message:
                  "Could not determine the active workspace directory (process cwd is host default). Retry with `workspace_cwd` set to your active workspace path, or verify antigravity-hindsight hooks are enabled.",
                process_cwd: process.cwd(),
              },
              null,
              2
            ),
          },
        ],
      }
    }

    const routerMeta = {
      plugin: "antigravity-hindsight",
      upstream_package: upstream.name,
      upstream_version: upstream.version,
      resolved_workspace: resolved.cwd,
      resolution_source: resolved.source,
      ...(resolved.sessionWorkspaces?.length ? { session_workspaces: resolved.sessionWorkspaces } : {}),
      process_cwd: process.cwd(),
      bridge_dir: bridgeDataDir(),
    }

    appendRouterLog("DEBUG", "routing tool call", {
      toolName,
      cwd: resolved.cwd,
      source: resolved.source,
    })

    const forwardedArgs = stripWorkspaceArgs(rawArgs)
    const callTimeoutMs = toolName === "hindsight_reflect" ? REFLECT_TIMEOUT_MS : DEFAULT_TOOL_TIMEOUT_MS

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const worker = await pool.getWorker(resolved.cwd)
      if (worker.disabled) {
        const body =
          toolName === "hindsight_diagnose"
            ? {
                disabled: true,
                workspace: resolved.cwd,
                harness,
                config: { path: configFile, exists: existsSync(configFile) },
                reason:
                  "Hindsight memory is disabled for this workspace by upstream config (e.g. optInOnly/optInPaths, requireGitRepo, disabled, or missing cloud token).",
                _router: { ...routerMeta, pool_size: pool.activeWorkerCount() },
              }
            : {
                disabled: true,
                workspace: resolved.cwd,
                message:
                  "Hindsight memory is disabled for this workspace (not matched by ~/.hindsight/coding-agent.json optInPaths / requireGitRepo / config).",
              }
        return {
          content: [{ type: "text", text: JSON.stringify(body, null, 2) }],
        }
      }

      if (!worker.toolNames.has(toolName)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: `Tool "${toolName}" is not enabled for workspace ${resolved.cwd} (e.g. writeTools may be disabled for this bank/path).`,
              }),
            },
          ],
        }
      }

      try {
        const result = await worker.client.callTool(
          { name: toolName, arguments: forwardedArgs },
          undefined,
          { timeout: callTimeoutMs }
        )
        if (toolName === "hindsight_diagnose") {
          return attachRouterDiagnostics(result, {
            ...routerMeta,
            pool_size: pool.activeWorkerCount(),
          })
        }
        if (toolName === "hindsight_list_pages" || toolName === "hindsight_search_pages") {
          return compactPageToolResult(toolName, result)
        }
        if (toolName === "hindsight_reflect" && result?.isError) {
          const errText = extractResultErrorText(result)
          if (TRANSIENT_REFLECT_ERROR_RE.test(errText)) {
            const fallback = await tryReflectDegradedFallback({
              worker,
              query: forwardedArgs.query,
              configFile,
              harness,
              reflectError: errText,
            })
            if (fallback) return fallback
          }
        }
        return result
      } catch (error) {
        if (attempt === 0 && worker.closed) {
          appendRouterLog("WARN", "upstream worker exited mid-call; retrying once", {
            cwd: resolved.cwd,
            toolName,
          })
          continue
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: error?.message ?? String(error),
                workspace: resolved.cwd,
              }),
            },
          ],
        }
      }
    }

    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({ error: "Upstream worker retry exhausted" }) }],
    }
  })

  return { server, pool, getToolTemplates }
}

export async function startRouterServer() {
  const upstream = resolveUpstream()
  const { server, pool, getToolTemplates } = createRouterServer({ upstream })

  // Warm schema cache before accepting calls so tools/list answers instantaneously
  await getToolTemplates()

  const transport = new StdioServerTransport()
  await server.connect(transport)

  let shuttingDown = false
  const shutdown = () => {
    if (shuttingDown) return
    shuttingDown = true
    void pool.closeAll().finally(() => process.exit(0))
  }
  process.stdin.once("end", shutdown)
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}

const isDirectEntry =
  process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isDirectEntry) {
  startRouterServer().catch((error) => {
    console.error("antigravity-hindsight mcp-router failed:", error)
    process.exit(1)
  })
}
