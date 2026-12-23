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
  isHostDefaultCwd,
  resolveFromActiveSessions,
  stripWorkspaceArgs,
} from "./workspace-bridge.js"

const DEFAULT_MAX_WORKERS = 6
const DEFAULT_IDLE_TTL_MS = 15 * 60 * 1000
const REAP_INTERVAL_MS = 60 * 1000
const REFLECT_TIMEOUT_MS = 360_000
const DEFAULT_TOOL_TIMEOUT_MS = 120_000
const ROOTS_TIMEOUT_MS = 2_000

const WORKSPACE_CWD_SCHEMA = {
  type: "string",
  description:
    "Optional absolute path of the active workspace directory. Normally resolved automatically from Antigravity hooks; pass explicitly only when multiple workspaces are active simultaneously or when prompted.",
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
    if (norm) return { status: "resolved", cwd: norm, source: "env-project-cwd" }
  }

  // Priority 2: Host-verified PreToolUse synchronous ticket (per-call authority)
  const ticket = consumeCallTicket(toolName, rawArgs)
  if (ticket?.cwd && !isHostDefaultCwd(ticket.cwd, pluginRoot)) {
    return {
      status: "resolved",
      cwd: ticket.cwd,
      source: ticket.matchedBy,
      conversationId: ticket.conversationId,
    }
  }

  // Priority 3: Explicit `workspace_cwd` argument
  const explicit = extractExplicitWorkspaceArg(rawArgs)
  if (explicit) {
    const norm = canonicalPath(explicit)
    if (norm && !isHostDefaultCwd(norm, pluginRoot)) {
      return { status: "resolved", cwd: norm, source: "explicit-arg" }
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
    }
  }
  if (fromSession.status === "ambiguous") {
    return {
      status: "ambiguous",
      workspaces: fromSession.workspaces,
    }
  }

  // Priority 6: Native CLI process.cwd() when launched inside a real project
  if (!isHostDefaultCwd(processCwd, pluginRoot)) {
    const norm = canonicalPath(processCwd)
    if (norm) return { status: "resolved", cwd: norm, source: "process-cwd" }
  }

  // Priority 7: Fail closed — never silently query `/`
  return { status: "unresolved" }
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
