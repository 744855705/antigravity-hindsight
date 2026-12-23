#!/usr/bin/env node
/**
 * Health check & multi-workspace smoke test for `antigravity-hindsight`.
 *
 * Usage:
 *   node bin/doctor.js
 *   node bin/doctor.js --cwd /path/to/workspace
 */

import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs"
import os from "node:os"
import path from "node:path"

import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

import { sharedConfigPath } from "../src/mcp-router.js"
import { PLUGIN_ROOT, resolveUpstream } from "../src/upstream.js"
import { canonicalPath, writeCallTicket } from "../src/workspace-bridge.js"

function parseArgs(argv) {
  let cwd = process.cwd()
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--cwd" && argv[i + 1]) {
      cwd = argv[i + 1]
      i += 1
    }
  }
  return { cwd: canonicalPath(cwd) || cwd }
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"))
  } catch {
    return null
  }
}

function line(status, message) {
  console.log(`[${status}] ${message}`)
}

async function smokeTestRouter(targetCwd) {
  const testDataDir = path.join(
    os.tmpdir(),
    `antigravity-hindsight-doctor-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  )
  const prevData = process.env.ANTIGRAVITY_HINDSIGHT_DATA
  process.env.ANTIGRAVITY_HINDSIGHT_DATA = testDataDir

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(PLUGIN_ROOT, "src", "mcp-router.js")],
    cwd: "/",
    env: {
      ...process.env,
      ANTIGRAVITY_HINDSIGHT_DATA: testDataDir,
      HINDSIGHT_MCP_HARNESS: "antigravity-cli",
    },
    stderr: "pipe",
  })
  const client = new Client({ name: "doctor", version: "0.1.0" }, { capabilities: {} })

  try {
    await client.connect(transport)
    const listed = await client.listTools()
    const toolNames = (listed.tools ?? []).map((t) => t.name)
    if (toolNames.length === 0) {
      line("FAIL", "MCP router exposed 0 tools when launched from cwd=/")
      return false
    }
    line("OK", `MCP router launched from cwd=/ and exposed ${toolNames.length} tools: ${toolNames.join(", ")}`)

    writeCallTicket({
      toolName: "hindsight_diagnose",
      args: {},
      cwd: targetCwd,
      conversationId: "doctor-smoke",
      rawToolName: "hindsight_diagnose",
    })

    const res = await client.callTool({ name: "hindsight_diagnose", arguments: {} })
    const text = res?.content?.[0]?.text || ""
    const parsed = JSON.parse(text)
    if (parsed.disabled) {
      line(
        "INFO",
        `Workspace ${targetCwd} is DISABLED by ~/.hindsight/coding-agent.json (whitelist active as expected; source=${parsed._router?.resolution_source})`
      )
    } else {
      line(
        "OK",
        `Workspace ${targetCwd} routed -> bank="${parsed.bank_id}" (source=${parsed._router?.resolution_source}, upstream=${parsed._router?.upstream_version})`
      )
    }
    return true
  } catch (error) {
    line("FAIL", `MCP router smoke test failed: ${error?.message ?? error}`)
    return false
  } finally {
    if (prevData === undefined) delete process.env.ANTIGRAVITY_HINDSIGHT_DATA
    else process.env.ANTIGRAVITY_HINDSIGHT_DATA = prevData
    try {
      await client.close()
    } catch {
      /* ignore */
    }
  }
}

async function main() {
  const { cwd } = parseArgs(process.argv.slice(2))
  let failed = false

  // 1. Upstream package
  let upstream
  try {
    upstream = resolveUpstream()
    line("OK", `Upstream package: ${upstream.name}@${upstream.version} (${upstream.root})`)
  } catch (error) {
    line("FAIL", error.message)
    process.exit(1)
  }

  // 2. Synced skills
  for (const skill of ["hindsight-coding-agent", "hindsight-coding-agent-setup"]) {
    const src = path.join(upstream.skillDir, skill, "SKILL.md")
    const dst = path.join(PLUGIN_ROOT, "skills", skill, "SKILL.md")
    if (!existsSync(dst)) {
      line("FAIL", `Missing synced skill ${dst} — run: npm run sync:upstream`)
      failed = true
    } else if (readFileSync(src, "utf8") !== readFileSync(dst, "utf8")) {
      line("WARN", `Skill ${skill} differs from upstream — run: npm run sync:upstream`)
    } else {
      line("OK", `Skill ${skill} in sync with upstream@${upstream.version}`)
    }
  }

  // 3. Antigravity plugin installation
  const geminiConfig = path.join(os.homedir(), ".gemini", "config")
  const pluginLink = path.join(geminiConfig, "plugins", "antigravity-hindsight")
  if (!existsSync(pluginLink)) {
    line(
      "WARN",
      `Not mounted yet at ${pluginLink} — run: ln -sfn "${PLUGIN_ROOT}" "${pluginLink}"`
    )
  } else {
    let targetInfo = pluginLink
    try {
      if (lstatSync(pluginLink).isSymbolicLink()) {
        targetInfo = `${pluginLink} -> ${readlinkSync(pluginLink)}`
      }
    } catch {
      /* ignore */
    }
    line("OK", `Antigravity plugin mounted: ${targetInfo}`)
  }

  // 4. Legacy official Antigravity registrations (avoid duplicate hooks/MCP/skills)
  const globalMcp = readJsonOrNull(path.join(geminiConfig, "mcp_config.json"))
  if (globalMcp?.mcpServers?.hindsight) {
    line(
      "WARN",
      `Legacy global MCP entry "hindsight" still present in ~/.gemini/config/mcp_config.json — run: npx @vectorize-io/hindsight-coding-agents uninstall antigravity-cli`
    )
  } else {
    line("OK", "No legacy global hindsight MCP collision in ~/.gemini/config/mcp_config.json")
  }

  const globalHooks = readJsonOrNull(path.join(geminiConfig, "hooks.json"))
  if (globalHooks && "coding-agents" in globalHooks) {
    line(
      "WARN",
      `Legacy "coding-agents" hooks still present in ~/.gemini/config/hooks.json — run: npx @vectorize-io/hindsight-coding-agents uninstall antigravity-cli`
    )
  } else {
    line("OK", "No legacy official hook duplication in ~/.gemini/config/hooks.json")
  }

  const legacySkill = path.join(geminiConfig, "skills", "hindsight-coding-agent")
  if (existsSync(legacySkill)) {
    line(
      "WARN",
      `Legacy standalone skill still present at ${legacySkill} — uninstall official antigravity-cli to avoid duplicates`
    )
  } else {
    line("OK", "No legacy standalone hindsight skills in ~/.gemini/config/skills/")
  }

  // 5. Shared config checks
  const cfgPath = sharedConfigPath()
  const cfg = readJsonOrNull(cfgPath)
  if (!cfg) {
    line("WARN", `Shared config not found at ${cfgPath}`)
  } else {
    line(
      "OK",
      `Shared config: ${cfgPath} (serverMode=${cfg.serverMode ?? "cloud"}, optInOnly=${Boolean(cfg.optInOnly)}, optInPaths=${Array.isArray(cfg.optInPaths) ? cfg.optInPaths.length : 0})`
    )
    if (!cfg.injectTimeoutMs || cfg.injectTimeoutMs <= 5000) {
      line(
        "WARN",
        `injectTimeoutMs is ${cfg.injectTimeoutMs ?? "5000 (default)"} — if recall times out against self-hosted server, raise to 15000`
      )
    } else {
      line("OK", `injectTimeoutMs=${cfg.injectTimeoutMs}ms`)
    }
    const digestInstalled = existsSync(path.join(geminiConfig, "plugins", "agent-hindsight-digest"))
    if (digestInstalled && cfg.retainSessions !== false) {
      line(
        "WARN",
        `agent-hindsight-digest is installed but retainSessions is not false in ${cfgPath}`
      )
    } else if (digestInstalled) {
      line("OK", "agent-hindsight-digest coexistence verified (retainSessions=false)")
    }
  }

  // 6. Router smoke test
  const smokeOk = await smokeTestRouter(cwd)
  if (!smokeOk) failed = true

  if (failed) process.exit(1)
}

main()
