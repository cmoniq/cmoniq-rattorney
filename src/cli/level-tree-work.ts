import { levelOf, type LevelNode } from "./levels.js"

/**
 * The levels of the incidents, of the memories and of the store.
 *
 * The words of the groups and of their subcommands live here, so that the usage of a
 * level and the refusal of an unknown word speak about the same words.
 */
export const INCIDENT_LEVEL: LevelNode = levelOf(
  "incident",
  "the incidents under investigation",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "open",
      "open an incident with its evidence",
      "--project <id> --title \"<title>\" [--severity low|medium|high|critical] [--evidence \"<evidence>\"] [--tags \"<t1,t2>\"]",
      ["--project", "--title", "--severity", "--evidence", "--tags"],
    ),
    levelOf(
      "list",
      "the incidents of a project",
      "[--project <id>] [--status \"<s1,s2>\"] [--tags \"<t1,t2>\"] [--triage] [--json]",
      ["--project", "--status", "--tags", "--triage", "--json", "--as-json"],
    ),
    levelOf("show", "one incident in full", "<id> [--json]", ["--json", "--as-json"]),
    levelOf(
      "update",
      "move an incident to another state",
      "<id> [--status open|investigating|mitigated|resolved] [--evidence \"<evidence>\"] [--root-cause \"<cause>\"] [--link-task <taskId>] [--tags \"<t1,t2>\" | --clear-tags | --add-tag \"<t1,t2>\" | --remove-tag \"<t1,t2>\"]",
      ["--status", "--evidence", "--root-cause", "--link-task", "--tags", "--clear-tags", "--add-tag", "--remove-tag"],
    ),
  ],
)

/** The levels of the memories. */
export const MEMORY_LEVEL: LevelNode = levelOf(
  "memory",
  "the shared memories of the sessions",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "add",
      "store a memory",
      "--title \"<title>\" (--body \"<md>\" | --body-file <path> | --stdin) [--kind decision|mechanism|preference|episode] [--date <YYYY-MM-DD>] [--tags \"<tag1,tag2>\"] [--id <id>] [--supersedes <id>]",
      ["--title", "--body", "--body-file", "--stdin", "--kind", "--date", "--tags", "--id", "--supersedes"],
    ),
    levelOf(
      "list",
      "the memories of the store",
      "[--kind decision|mechanism|preference|episode] [--tags \"<tag1,tag2>\"] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--supersedes <id>] [--include-superseded] [--limit <n>] [--json | --as-json]",
      ["--kind", "--tags", "--since", "--until", "--supersedes", "--include-superseded", "--limit", "--json", "--as-json"],
    ),
    levelOf("show", "one memory in full", "<id> [--json | --as-json]", ["--json", "--as-json"]),
    levelOf(
      "search",
      "the memories that carry a text",
      '"<text>" [--kind decision|mechanism|preference|episode] [--tags "<tag1,tag2>"] [--since <YYYY-MM-DD>] [--until <YYYY-MM-DD>] [--include-superseded] [--limit <n>] [--json | --as-json]',
      ["--kind", "--tags", "--since", "--until", "--include-superseded", "--limit", "--json", "--as-json"],
    ),
    levelOf(
      "import",
      "import the memories of a directory",
      "[--dir <dir>] [--index <n>] [--dry-run] [--include-readme]",
      ["--dir", "--index", "--dry-run", "--include-readme"],
    ),
    levelOf("export", "write the memories to a directory", "[--out <dir>]", ["--out", "--out-dir"]),
  ],
)

/** The levels of the store. */
export const STORE_LEVEL: LevelNode = levelOf(
  "store",
  "the store of the records",
  "<subcommand> [options]",
  [],
  [levelOf("init", "prepare the store", "", []), levelOf("health", "the state of the store", "", [])],
)
