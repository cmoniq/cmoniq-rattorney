import { execFileSync } from "node:child_process"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cloneScratchRepo } from "./git-worktree-template.js"
/**
 * Proves TST-RAT-004, TST-RAT-006, TST-RAT-023, TST-RAT-024, TST-RAT-025, TST-RAT-074, TST-RAT-088, TST-RAT-089, TST-RAT-133 — the system requirements whose proof this suite carries.
 */

export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
export function initScratchRepo(): string {
  return cloneScratchRepo(mkdtempSync(join(tmpdir(), "rattorney-repo-")))
}
