/**
 * The environment a git command runs in when it names a directory of its own.
 *
 * Git reads the variables that name a repository before it looks at the directory it was
 * given: a `GIT_DIR` in the environment wins over `-C <directory>`. Git itself sets them for
 * every hook it runs, so a command that inherits them acts on the repository of the hook -
 * and a test that inherits them writes into the real repository instead of into its fixture.
 */

/** The variables that tell git which repository to act on. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
] as const

/**
 * The environment of a git command that acts on the directory it is given.
 *
 * The variables that name a repository are taken out; the rest of the environment stays, so
 * the command keeps the configuration of the machine - the hooks path, the identity, the
 * settings of the user.
 */
export function gitEnvironment(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const name of REPOSITORY_VARIABLES) delete env[name]
  return extra ? { ...env, ...extra } : env
}
