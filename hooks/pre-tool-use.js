#!/usr/bin/env node
/**
 * Antigravity `PreToolUse` hook:
 * Runs synchronously right before Antigravity executes a matching MCP tool call.
 * Captures the authoritative workspace path (`workspacePaths[0] || cwd`) from
 * Antigravity's hook payload and writes a short-lived lock-free ticket consumed
 * immediately by `src/mcp-router.js`.
 *
 * Always fails open with `{"decision":"allow"}` so it never blocks tool calls.
 */

import {
  antigravityEventCwd,
  antigravityEventWorkspaces,
  appendRouterLog,
  normalizeHindsightToolCall,
  parseStdinJsonBuffer,
  readStdinBuffer,
  recordSessionWorkspace,
  writeCallTicket,
} from "../src/workspace-bridge.js"

try {
  const ev = parseStdinJsonBuffer(readStdinBuffer())
  const workspaces = antigravityEventWorkspaces(ev)
  const cwd = workspaces[0] || antigravityEventCwd(ev)
  const toolCall = ev.toolCall

  if (cwd) {
    recordSessionWorkspace({
      conversationId: ev.conversationId,
      cwd,
      workspaces,
      source: "pre-tool-use",
    })
  }

  const matched = normalizeHindsightToolCall(toolCall?.name, toolCall?.args)
  if (matched && cwd) {
    writeCallTicket({
      toolName: matched.toolName,
      args: matched.innerArgs,
      cwd,
      workspaces,
      conversationId: ev.conversationId,
      toolCallId: toolCall?.id,
      rawToolName: toolCall?.name,
    })
    appendRouterLog("DEBUG", "pre-tool-use ticket written", {
      rawToolName: toolCall?.name,
      toolName: matched.toolName,
      cwd,
      conversationId: ev.conversationId,
    })
  } else {
    appendRouterLog("DEBUG", "pre-tool-use ignored non-hindsight call", {
      rawToolName: toolCall?.name,
      hasCwd: Boolean(cwd),
    })
  }
} catch (error) {
  appendRouterLog("WARN", "pre-tool-use hook error (fail-open)", {
    error: error?.message ?? String(error),
  })
}

process.stdout.write('{"decision":"allow"}\n')
