import { gitInCheckout } from "../hooks/git-commands.js"

/**
 * The uncommitted files of a checkout.
 *
 * The status of the checkout is the source: staged, modified and untracked entries are all
 * uncommitted work, and every one of them is a file a move of a branch could overwrite.
 * The hash of the bytes of the file is what proves afterwards that the file is as it was.
 */

/** One uncommitted file of a checkout. */
export interface UncommittedFile {
  /** The path of the file, relative to the root of the checkout. */
  readonly path: string
  /** The hash of the bytes of the file; "missing" when the file is gone from the worktree. */
  readonly hash: string
}

/** The hash of a file that is not in the worktree. */
export const MISSING_HASH = "missing"

/**
 * The uncommitted files of a checkout, with the hash of their bytes.
 *
 * The status is read with the NUL separator, because a path may hold a space or a line
 * break - a text of lines loses such a path before it can be compared.
 */
export function uncommittedFiles(checkoutPath: string): UncommittedFile[] {
  const status = statusOf(checkoutPath)
  const files: UncommittedFile[] = []
  const fields = status.split("\0")
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index] ?? ""
    if (field === "") continue
    const path = field.slice(3)
    if (path === "") continue
    // A rename or a copy carries the path it came from in the next field.
    if (field[0] === "R" || field[0] === "C") index += 1
    files.push({ path, hash: hashOfFile(checkoutPath, path) })
  }
  return files
}

/** The status of a checkout, with the NUL separator; the empty text when git cannot answer. */
function statusOf(checkoutPath: string): string {
  try {
    return gitInCheckout(checkoutPath, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "-z"])
  } catch {
    return ""
  }
}

/** The hash of the bytes of a file of a checkout; "missing" when the file is gone. */
function hashOfFile(checkoutPath: string, path: string): string {
  try {
    return gitInCheckout(checkoutPath, ["hash-object", "--", path]).trim()
  } catch {
    return MISSING_HASH
  }
}

/**
 * The uncommitted files that are not as they were.
 *
 * The recording is what proves that the files of the checkout survived a move of a branch:
 * a file that changed has a different hash, and a file that is gone is "missing".
 */
export function changedUncommittedFiles(
  recorded: readonly UncommittedFile[],
  checkoutPath: string,
): UncommittedFile[] {
  return recorded.filter((file) => hashOfFile(checkoutPath, file.path) !== file.hash)
}
