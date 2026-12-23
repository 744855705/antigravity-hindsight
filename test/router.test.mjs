import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

import { compactPageDescription } from "../src/mcp-router.js"
import { PLUGIN_ROOT } from "../src/upstream.js"
import {
  canonicalPath,
  consumeCallTicket,
  normalizeHindsightToolCall,
  recordSessionWorkspace,
  writeCallTicket,
} from "../src/workspace-bridge.js"

function makeTempGitRepo(parentDir, name) {
  const dir = path.join(parentDir, name)
  execFileSync("git", ["init", "-q", dir])
  return canonicalPath(dir)
}

function writeConfig(filePath, obj, bumpSeconds = 0) {
  writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`)
  if (bumpSeconds) {
    const future = new Date(Date.now() + bumpSeconds * 1000)
    utimesSync(filePath, future, future)
  }
}

function runPreToolHook({ dataDir, workspace, toolName, args = {}, conversationId = "conv-1" }) {
  const payload = {
    conversationId,
    workspacePaths: workspace ? [workspace] : [],
    cwd: workspace || "/",
    hookEventName: "PreToolUse",
    toolCall: {
      id: `call-${Math.random().toString(36).slice(2, 8)}`,
      name: toolName,
      args,
    },
  }
  const res = spawnSync(process.execPath, [path.join(PLUGIN_ROOT, "hooks", "pre-tool-use.js")], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      ANTIGRAVITY_HINDSIGHT_DATA: dataDir,
    },
  })
  assert.equal(res.status, 0, `pre-tool-use hook failed: ${res.stderr}`)
  const out = JSON.parse(res.stdout.trim())
  assert.equal(out.decision, "allow")
}

async function connectRouter({ configFile, dataDir, cwd = "/" }) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PLUGIN_ROOT, "src", "mcp-router.js")],
    cwd,
    env: {
      ...process.env,
      HINDSIGHT_CONFIG: configFile,
      ANTIGRAVITY_HINDSIGHT_DATA: dataDir,
      HINDSIGHT_MCP_HARNESS: "antigravity-cli",
    },
    stderr: "pipe",
  })
  const client = new Client({ name: "test-client", version: "0.1.0" }, { capabilities: {} })
  await client.connect(transport)
  return { client, transport }
}

function parseToolJson(result) {
  assert.ok(Array.isArray(result?.content) && result.content.length > 0, "expected MCP content")
  return JSON.parse(result.content[0].text)
}

test("multi-workspace MCP router: cwd=/ discovery, whitelist enforcement, concurrent routing, hot-reload, ambiguity fail-closed", async (t) => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-test-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const repoAlpha = makeTempGitRepo(sandbox, "repo-alpha")
  const repoBeta = makeTempGitRepo(sandbox, "repo-beta")
  const repoGamma = makeTempGitRepo(sandbox, "repo-gamma")
  const configFile = path.join(sandbox, "coding-agent.json")
  const dataDir = path.join(sandbox, "bridge-data")

  writeConfig(configFile, {
    serverMode: "self-hosted",
    apiUrl: "http://127.0.0.1:1",
    apiToken: "test-token",
    bankIdTemplate: "coding-agent::{gitProject}",
    retainSessions: false,
    optInOnly: true,
    optInPaths: [repoAlpha, repoBeta],
  })

  // Launch router from `/` exactly like Antigravity Desktop
  const { client } = await connectRouter({ configFile, dataDir, cwd: "/" })
  t.after(async () => {
    await client.close().catch(() => {})
  })

  // 1. Tool list MUST be exposed even when process.cwd() === "/" and optInOnly === true
  const listed = await client.listTools()
  const names = new Set(listed.tools.map((tool) => tool.name))
  assert.ok(names.has("hindsight_search_pages"))
  assert.ok(names.has("hindsight_list_pages"))
  assert.ok(names.has("hindsight_read_page"))
  assert.ok(names.has("hindsight_reflect"))
  assert.ok(names.has("hindsight_diagnose"))
  assert.ok(names.has("hindsight_sync_status"))
  assert.ok(names.has("hindsight_capture_initiative"))
  assert.ok(names.has("hindsight_ingest_document"))
  for (const tool of listed.tools) {
    assert.ok(
      tool.inputSchema?.properties?.workspace_cwd,
      `tool ${tool.name} should expose optional workspace_cwd`
    )
  }

  // 2. Fail-closed when no workspace context exists and cwd === "/"
  const unresolvedRes = await client.callTool({ name: "hindsight_diagnose", arguments: {} })
  assert.equal(unresolvedRes.isError, true)
  assert.equal(parseToolJson(unresolvedRes).error, "workspace_unresolved")

  // 3. Route repo-alpha via direct prefixed PreToolUse tool name
  runPreToolHook({
    dataDir,
    workspace: repoAlpha,
    toolName: "mcp_hindsight_hindsight_diagnose",
    args: {},
    conversationId: "conv-alpha",
  })
  const diagAlpha = parseToolJson(await client.callTool({ name: "hindsight_diagnose", arguments: {} }))
  assert.equal(diagAlpha.bank_id, "coding-agent::repo-alpha")
  assert.equal(canonicalPath(diagAlpha.workspace), repoAlpha)
  assert.equal(diagAlpha.config.disabled, false)
  assert.equal(diagAlpha._router.resolution_source, "pre-tool-ticket-exact")
  assert.equal(diagAlpha._router.pool_size, 1)

  // 4. Route repo-beta on the SAME router process via `mcp_tool` wrapper format
  runPreToolHook({
    dataDir,
    workspace: repoBeta,
    toolName: "mcp_tool",
    args: {
      serverName: "hindsight",
      toolName: "hindsight_diagnose",
      arguments: {},
    },
    conversationId: "conv-beta",
  })
  const diagBeta = parseToolJson(await client.callTool({ name: "hindsight_diagnose", arguments: {} }))
  assert.equal(diagBeta.bank_id, "coding-agent::repo-beta")
  assert.equal(canonicalPath(diagBeta.workspace), repoBeta)
  assert.equal(diagBeta.config.disabled, false)
  assert.equal(diagBeta._router.resolution_source, "pre-tool-ticket-exact")
  assert.equal(diagBeta._router.pool_size, 2)

  // 5. Non-opted-in repo-gamma is strictly blocked by upstream whitelist (zero HTTP calls, no extra worker kept)
  runPreToolHook({
    dataDir,
    workspace: repoGamma,
    toolName: "hindsight_diagnose",
    args: {},
    conversationId: "conv-gamma",
  })
  const diagGammaBlocked = parseToolJson(
    await client.callTool({ name: "hindsight_diagnose", arguments: {} })
  )
  assert.equal(diagGammaBlocked.disabled, true)
  assert.equal(canonicalPath(diagGammaBlocked.workspace), repoGamma)
  assert.equal(diagGammaBlocked._router.pool_size, 2)

  runPreToolHook({
    dataDir,
    workspace: repoGamma,
    toolName: "hindsight_list_pages",
    args: {},
    conversationId: "conv-gamma",
  })
  const listGammaBlocked = parseToolJson(
    await client.callTool({ name: "hindsight_list_pages", arguments: {} })
  )
  assert.equal(listGammaBlocked.disabled, true)

  // 6. Hot-reload: add repo-gamma to optInPaths WITHOUT restarting the MCP router
  writeConfig(
    configFile,
    {
      serverMode: "self-hosted",
      apiUrl: "http://127.0.0.1:1",
      apiToken: "test-token",
      bankIdTemplate: "coding-agent::{gitProject}",
      retainSessions: false,
      optInOnly: true,
      optInPaths: [repoAlpha, repoBeta, repoGamma],
    },
    5
  )
  runPreToolHook({
    dataDir,
    workspace: repoGamma,
    toolName: "hindsight_diagnose",
    args: {},
    conversationId: "conv-gamma",
  })
  const diagGammaEnabled = parseToolJson(
    await client.callTool({ name: "hindsight_diagnose", arguments: {} })
  )
  assert.equal(diagGammaEnabled.bank_id, "coding-agent::repo-gamma")
  assert.equal(diagGammaEnabled.config.disabled, false)

  // 7. PreInvocation fallback: simultaneous sessions without PreToolUse ticket fail closed (ambiguous)
  //    and recover cleanly when explicit `workspace_cwd` is supplied
  const prevEnv = process.env.ANTIGRAVITY_HINDSIGHT_DATA
  process.env.ANTIGRAVITY_HINDSIGHT_DATA = dataDir
  try {
    const now = Date.now()
    recordSessionWorkspace({ conversationId: "s1", cwd: repoAlpha, now })
    recordSessionWorkspace({ conversationId: "s2", cwd: repoBeta, now: now + 10 })
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_HINDSIGHT_DATA
    else process.env.ANTIGRAVITY_HINDSIGHT_DATA = prevEnv
  }

  const ambigRes = await client.callTool({ name: "hindsight_diagnose", arguments: {} })
  assert.equal(ambigRes.isError, true)
  assert.equal(parseToolJson(ambigRes).error, "ambiguous_workspace")

  const explicitRes = parseToolJson(
    await client.callTool({ name: "hindsight_diagnose", arguments: { workspace_cwd: repoBeta } })
  )
  assert.equal(explicitRes.bank_id, "coding-agent::repo-beta")
  assert.equal(explicitRes._router.resolution_source, "explicit-arg")
})

test("respects writeTools: false from shared config during schema discovery", async (t) => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-ro-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const configFile = path.join(sandbox, "coding-agent.json")
  const dataDir = path.join(sandbox, "bridge-data")
  writeConfig(configFile, {
    serverMode: "self-hosted",
    apiUrl: "http://127.0.0.1:1",
    optInOnly: true,
    optInPaths: [],
    writeTools: false,
  })

  const { client } = await connectRouter({ configFile, dataDir, cwd: "/" })
  t.after(async () => {
    await client.close().catch(() => {})
  })

  const listed = await client.listTools()
  const names = new Set(listed.tools.map((tool) => tool.name))
  assert.ok(names.has("hindsight_search_pages"))
  assert.equal(names.has("hindsight_capture_initiative"), false)
  assert.equal(names.has("hindsight_ingest_document"), false)
})

test("normalizes all Antigravity MCP tool naming conventions", () => {
  assert.deepEqual(normalizeHindsightToolCall("hindsight_diagnose", {}), {
    toolName: "hindsight_diagnose",
    innerArgs: {},
  })
  assert.deepEqual(
    normalizeHindsightToolCall("mcp_hindsight_hindsight_search_pages", { query: "abc" }),
    { toolName: "hindsight_search_pages", innerArgs: { query: "abc" } }
  )
  assert.deepEqual(
    normalizeHindsightToolCall("mcp__hindsight__hindsight_list_pages", {}),
    { toolName: "hindsight_list_pages", innerArgs: {} }
  )
  assert.deepEqual(
    normalizeHindsightToolCall("hindsight:hindsight_read_page", { page_id: "kp-1" }),
    { toolName: "hindsight_read_page", innerArgs: { page_id: "kp-1" } }
  )
  assert.deepEqual(
    normalizeHindsightToolCall("mcp_tool", {
      serverName: "hindsight",
      toolName: "hindsight_reflect",
      arguments: '{"query":"why"}',
    }),
    { toolName: "hindsight_reflect", innerArgs: { query: "why" } }
  )
  assert.deepEqual(
    normalizeHindsightToolCall("call_mcp_tool", {
      ServerName: "antigravity-hindsight_hindsight",
      ToolName: "hindsight_search_pages",
      Arguments: { query: "architecture" },
    }),
    { toolName: "hindsight_search_pages", innerArgs: { query: "architecture" } }
  )
  assert.equal(normalizeHindsightToolCall("run_command", { CommandLine: "ls" }), null)
  assert.equal(normalizeHindsightToolCall("mcp_other_search", { query: "x" }), null)
})

test("concurrent interleaved PreToolUse tickets match exact (toolName, args) even out of order", (t) => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-tickets-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))
  const prev = process.env.ANTIGRAVITY_HINDSIGHT_DATA
  process.env.ANTIGRAVITY_HINDSIGHT_DATA = sandbox
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_HINDSIGHT_DATA
    else process.env.ANTIGRAVITY_HINDSIGHT_DATA = prev
  })

  const repoA = path.join(sandbox, "a")
  const repoB = path.join(sandbox, "b")
  writeCallTicket({ toolName: "hindsight_search_pages", args: { query: "alpha" }, cwd: repoA })
  writeCallTicket({ toolName: "hindsight_search_pages", args: { query: "beta" }, cwd: repoB })

  const hitB = consumeCallTicket("hindsight_search_pages", { query: "beta" })
  assert.equal(hitB?.cwd, canonicalPath(repoB))
  assert.equal(hitB?.matchedBy, "pre-tool-ticket-exact")

  const hitA = consumeCallTicket("hindsight_search_pages", { query: "alpha" })
  assert.equal(hitA?.cwd, canonicalPath(repoA))
  assert.equal(hitA?.matchedBy, "pre-tool-ticket-exact")

  assert.equal(consumeCallTicket("hindsight_search_pages", { query: "alpha" }), undefined)
})

test("mcp_config.json exact launcher works when spawned from cwd=/", async (t) => {
  const { readFileSync } = await import("node:fs")
  const mcpCfg = JSON.parse(readFileSync(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf8"))
  const spec = mcpCfg.mcpServers.hindsight
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-launch-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const cfgPath = path.join(sandbox, "coding-agent.json")
  writeConfig(cfgPath, {
    serverMode: "self-hosted",
    apiUrl: "http://127.0.0.1:1",
    optInOnly: true,
    optInPaths: [],
  })

  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    cwd: "/",
    env: {
      ...process.env,
      ...(spec.env ?? {}),
      PLUGIN_ROOT,
      HINDSIGHT_CONFIG: cfgPath,
      ANTIGRAVITY_HINDSIGHT_DATA: path.join(sandbox, "data"),
    },
    stderr: "pipe",
  })
  const client = new Client({ name: "launcher-test", version: "0.1.0" }, { capabilities: {} })
  await client.connect(transport)
  t.after(async () => {
    await client.close().catch(() => {})
  })

  const listed = await client.listTools()
  assert.ok((listed.tools?.length ?? 0) >= 6, "mcp_config.json launcher should expose upstream tools")
})

test("multi-workspace explicit workspace_cwd overrides session primary and works even for PLUGIN_ROOT", async (t) => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-multiws-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const repoPrimary = makeTempGitRepo(sandbox, "repo-primary")
  const configFile = path.join(sandbox, "coding-agent.json")
  const dataDir = path.join(sandbox, "bridge-data")

  writeConfig(configFile, {
    serverMode: "self-hosted",
    apiUrl: "http://127.0.0.1:1",
    apiToken: "test-token",
    bankIdTemplate: "coding-agent::{gitProject}",
    retainSessions: false,
    optInOnly: true,
    optInPaths: [repoPrimary, PLUGIN_ROOT],
  })

  // Router launched with process.cwd() === PLUGIN_ROOT (matching Antigravity plugin MCP behavior)
  const { client } = await connectRouter({ configFile, dataDir, cwd: PLUGIN_ROOT })
  t.after(async () => {
    await client.close().catch(() => {})
  })

  // Record a multi-workspace session where repoPrimary is workspacePaths[0] and PLUGIN_ROOT is workspacePaths[1]
  const prevEnv = process.env.ANTIGRAVITY_HINDSIGHT_DATA
  process.env.ANTIGRAVITY_HINDSIGHT_DATA = dataDir
  try {
    recordSessionWorkspace({
      conversationId: "conv-multi",
      cwd: repoPrimary,
      workspaces: [repoPrimary, PLUGIN_ROOT],
    })
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_HINDSIGHT_DATA
    else process.env.ANTIGRAVITY_HINDSIGHT_DATA = prevEnv
  }

  // Without workspace_cwd -> resolves to primary workspace
  const primaryDiag = parseToolJson(await client.callTool({ name: "hindsight_diagnose", arguments: {} }))
  assert.equal(primaryDiag.bank_id, "coding-agent::repo-primary")
  assert.equal(primaryDiag._router.resolution_source, "pre-invocation-single")
  assert.equal(primaryDiag._router.pool_size, 1)

  // Even if PreToolUse wrote a ticket for repoPrimary, explicit workspace_cwd=PLUGIN_ROOT MUST win
  runPreToolHook({
    dataDir,
    workspace: repoPrimary,
    toolName: "call_mcp_tool",
    args: {
      ServerName: "antigravity-hindsight_hindsight",
      ToolName: "hindsight_diagnose",
      Arguments: { workspace_cwd: PLUGIN_ROOT },
    },
    conversationId: "conv-multi",
  })
  const pluginDiag = parseToolJson(
    await client.callTool({ name: "hindsight_diagnose", arguments: { workspace_cwd: PLUGIN_ROOT } })
  )
  assert.equal(canonicalPath(pluginDiag.workspace), canonicalPath(PLUGIN_ROOT))
  assert.equal(pluginDiag.bank_id, `coding-agent::${path.basename(PLUGIN_ROOT)}`)
  assert.equal(pluginDiag._router.resolution_source, "explicit-arg")
  assert.equal(pluginDiag._router.pool_size, 2)
})

test("hindsight_reflect degrades gracefully to /memories/recall + compact pages on ECONNRESET", async (t) => {
  const sandbox = mkdtempSync(path.join(os.tmpdir(), "ag-hindsight-reflect-"))
  t.after(() => rmSync(sandbox, { recursive: true, force: true }))

  const repo = makeTempGitRepo(sandbox, "repo-reflect")
  const verboseDesc =
    "What are the significant technical decisions made in this project and the rationale behind them? Scope this page to repo-reflect ITSELF: the bank also holds facts about external tools and libraries that belong to somebody else's codebase."

  const server = http.createServer((req, res) => {
    const url = req.url || ""
    if (req.method === "POST" && url.includes("/reflect")) {
      // Simulate 60s reverse-proxy TCP reset
      req.socket.destroy()
      return
    }
    if (req.method === "POST" && url.includes("/memories/recall")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          results: [
            { type: "observation", text: "Decision A: keep upstream zero-patch", proof_count: 3 },
            { type: "world", text: "Decision B: route per workspace_cwd" },
          ],
        })
      )
      return
    }
    if (req.method === "GET" && url.includes("/pages/search")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          results: [
            {
              id: "kp-decisions",
              name: "Key decisions and rationale",
              source_query: verboseDesc,
              snippet: "Zero-patch upstream wrapper...",
            },
          ],
        })
      )
      return
    }
    if (req.method === "GET" && url.includes("/pages/tree")) {
      res.writeHead(200, { "Content-Type": "application/json" })
      res.end(
        JSON.stringify({
          roots: [
            {
              kind: "page",
              id: "kp-decisions",
              name: "Key decisions and rationale",
              description: verboseDesc,
            },
          ],
        })
      )
      return
    }
    res.writeHead(404, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ detail: "not found" }))
  })

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const { port } = server.address()

  const configFile = path.join(sandbox, "coding-agent.json")
  const dataDir = path.join(sandbox, "bridge-data")
  writeConfig(configFile, {
    serverMode: "self-hosted",
    apiUrl: `http://127.0.0.1:${port}`,
    apiToken: "test-token",
    bankIdTemplate: "coding-agent::{gitProject}",
    optInOnly: true,
    optInPaths: [repo],
  })

  const { client } = await connectRouter({ configFile, dataDir, cwd: "/" })
  t.after(async () => {
    await client.close().catch(() => {})
  })

  // 1. list_pages trims repetitive "Scope this page to ..." prompt boilerplate
  const pagesRes = parseToolJson(
    await client.callTool({ name: "hindsight_list_pages", arguments: { workspace_cwd: repo } })
  )
  assert.equal(pagesRes.items.length, 1)
  assert.ok(!pagesRes.items[0].description.includes("Scope this page to"))
  assert.ok(pagesRes.items[0].description.length <= 160)

  // 2. reflect ECONNRESET degrades smoothly to recall + matching_pages
  const reflectRaw = await client.callTool({
    name: "hindsight_reflect",
    arguments: { query: "为什么零侵入？", workspace_cwd: repo },
  })
  assert.ok(!reflectRaw.isError, "degraded reflect fallback should return structured non-error output")
  const reflectRes = parseToolJson(reflectRaw)
  assert.equal(reflectRes.degraded, true)
  assert.equal(reflectRes.bank_id, "coding-agent::repo-reflect")
  assert.equal(reflectRes.memories.length, 2)
  assert.equal(reflectRes.memories[0].text, "Decision A: keep upstream zero-patch")
  assert.equal(reflectRes.matching_pages.length, 1)
  assert.ok(!reflectRes.matching_pages[0].description.includes("Scope this page to"))
})

test("compactPageDescription strips Scope boilerplate and keeps concise summary", () => {
  const raw =
    "What are the core concepts, domain abstractions, and key entities in this project — the vocabulary a developer must understand? For each, explain what it represents. Scope this page to foo ITSELF: very long boilerplate..."
  const out = compactPageDescription(raw)
  assert.equal(
    out,
    "What are the core concepts, domain abstractions, and key entities in this project — the vocabulary a developer must understand?"
  )
})



