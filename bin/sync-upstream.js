#!/usr/bin/env node
/**
 * Synchronizes bundled skills from the untouched upstream npm package
 * `@vectorize-io/hindsight-coding-agents` into `./skills/` and validates all
 * required upstream dist entrypoints.
 *
 * Run after every `npm update @vectorize-io/hindsight-coding-agents` (or via
 * `npm run update:upstream`).
 */

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs"
import path from "node:path"

import { PLUGIN_ROOT, resolveUpstream } from "../src/upstream.js"

const SKILL_NAMES = ["hindsight-coding-agent", "hindsight-coding-agent-setup"]

function clearLeftovers(targetDir) {
  const parent = path.dirname(targetDir)
  if (!existsSync(parent)) return
  const base = path.basename(targetDir)
  for (const name of readdirSync(parent)) {
    if (name.startsWith(`${base}.tmp-`) || name.startsWith(`${base}.old-`)) {
      rmSync(path.join(parent, name), { recursive: true, force: true })
    }
  }
}

function replaceDirAtomic(src, dst) {
  mkdirSync(path.dirname(dst), { recursive: true })
  clearLeftovers(dst)
  const tmp = `${dst}.tmp-${process.pid}`
  const old = `${dst}.old-${process.pid}`
  try {
    cpSync(src, tmp, { recursive: true })
    if (existsSync(dst)) renameSync(dst, old)
    renameSync(tmp, dst)
  } catch (error) {
    rmSync(tmp, { recursive: true, force: true })
    if (!existsSync(dst) && existsSync(old)) renameSync(old, dst)
    throw error
  }
  rmSync(old, { recursive: true, force: true })
}

function main() {
  const upstream = resolveUpstream()
  const targetSkillsRoot = path.join(PLUGIN_ROOT, "skills")
  mkdirSync(targetSkillsRoot, { recursive: true })

  let updated = 0
  let unchanged = 0

  for (const skillName of SKILL_NAMES) {
    const src = path.join(upstream.skillDir, skillName)
    const srcMd = path.join(src, "SKILL.md")
    if (!existsSync(srcMd)) {
      throw new Error(`Upstream skill missing: ${srcMd}`)
    }
    const dst = path.join(targetSkillsRoot, skillName)
    const dstMd = path.join(dst, "SKILL.md")
    const same = existsSync(dstMd) && readFileSync(srcMd, "utf8") === readFileSync(dstMd, "utf8")
    if (same) {
      unchanged += 1
    } else {
      replaceDirAtomic(src, dst)
      updated += 1
    }
  }

  console.log(
    `[sync-upstream] ${upstream.name}@${upstream.version} verified — skills: ${updated} updated, ${unchanged} unchanged`
  )
}

main()
