/**
 * The runner of the git commands the gates ask.
 *
 * The commands live in their own module because the questions about a checkout
 * (`git-checkout.ts`) and the way out of an offline refusal (`offline-recovery.ts`) need
 * them too - and a module that the gates import back would close a cycle.
 */

import { execFileSync } from "node:child_process"
import { realpathSync } from "node:fs"
import { gitEnvironment } from "../core/git-environment.js"

/**
 * Run a git command in a checkout.
 *
 * The command acts on the repository of the directory it is given, and the environment of
 * the caller wins: a hook knows the repository it belongs to.
 */
export function git(cwd: string, args: string[], envExtra?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: envExtra ? { ...process.env, ...envExtra } : process.env,
    stdio: ["ignore", "pipe", "pipe"],
    // A commit that removes a corpus carries a diff of tens of megabytes; the default buffer of
    // one megabyte cuts it off, and the diff of the commit cannot be read any more.
    maxBuffer: 256 * 1024 * 1024,
  })
}

/**
 * Run a git command that answers a question about a checkout.
 *
 * The question is "which checkout is this directory", so the directory alone has to decide:
 * the variables that name a repository are taken out, because git reads them before the
 * directory it was given - and the environment of a hook names the repository of the hook.
 */
export function gitInCheckout(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  })
}

/** The canonical path of a file or a directory; the path itself when it does not exist. */
export function canonical(p: string): string {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}
