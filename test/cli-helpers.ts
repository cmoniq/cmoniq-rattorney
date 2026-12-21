import { execFileSync } from "node:child_process"
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
/**
 * Proves TST-RAT-004, TST-RAT-006, TST-RAT-023, TST-RAT-024, TST-RAT-025, TST-RAT-074, TST-RAT-088, TST-RAT-089, TST-RAT-133 — the system requirements whose proof this suite carries.
 */


export function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}
export function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-repo-")))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  // Disable any global core.hooksPath inside the scratch repo so our hook calls are direct.
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}
