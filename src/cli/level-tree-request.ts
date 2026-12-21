import { levelOf, type LevelNode } from "./levels.js"
import { MESSAGE_VIEW_OPTIONS, MESSAGE_VIEW_USAGE } from "../core/message-view.js"

/**
 * The levels of the request contract.
 *
 * The words of the group and of its subcommands live here, so that the usage of a level
 * and the refusal of an unknown word speak about the same words.
 */
export const REQUEST_LEVEL: LevelNode = levelOf(
  "request",
  "the request contract of a session",
  "<subcommand> [options]",
  [],
  [
    levelOf(
      "prompt",
      "record the prompt of a session",
      "--session <id> --text \"<prompt>\" [--repo <dir>]",
      ["--session", "--text", "--repo"],
    ),
    levelOf(
      "reading",
      "record the reading of a message",
      "--session <id> [--json '<json>' | --stdin | --chat \"<line>\"] [--facts \"<facts>\"] [--self-disclosure \"<text>\"]",
      ["--session", "--json", "--stdin", "--chat", "--facts", "--self-disclosure"],
      [],
      [
        `rattorney request reading --session <id> --json '{"facts":"...","self-disclosure":"...","mood":[{"target":"...","sentiment":"..."}],"requests":[{"title":"<= 65 chars","requested-action":"...","expected-result":"...","higher-goal":"...","ambiguity":{"text":"...","verdict":"unimportant"}}]}'`,
        `rattorney request reading --session <id> --chat "no task - read-only" --facts "..."`,
      ],
    ),
    levelOf(
      "clarify",
      "ask the blocking questions of a request",
      "--session <id> [--request <id>] [--question \"<question>\"] [--json '<json>' | --stdin]",
      ["--session", "--request", "--question", "--json", "--stdin"],
    ),
    levelOf(
      "question",
      "ask the question of a request",
      "--session <id> [--request <id>] [--question \"<question>\"] [--json '<json>' | --stdin]",
      ["--session", "--request", "--question", "--json", "--stdin"],
    ),
    levelOf(
      "validation",
      "record the verdict of a request",
      "--session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result \"<result>\"] [--evidence \"<evidence>\"] [--paths \"<a,b>\"] [--repo <dir>]",
      ["--session", "--request", "--verdict", "--expected-result", "--evidence", "--paths", "--repo"],
    ),
    levelOf(
      "response",
      "record the answer of a session",
      "--session <id> --text \"<response>\"",
      ["--session", "--text"],
    ),
    levelOf(
      "status",
      "the state of the requests of a session",
      "[--session <id>]",
      ["--session"],
    ),
    levelOf(
      "session",
      "the messages of a session: the governing message, and each part an option names",
      `[--session <id>] ${MESSAGE_VIEW_USAGE}`,
      ["--session", ...MESSAGE_VIEW_OPTIONS.map((option) => `--${option}`)],
    ),
    levelOf(
      "thread",
      "the continuation of a request",
      "[--session <id>] --request <id>",
      ["--session", "--request"],
    ),
    levelOf(
      "open",
      "the requests that are in progress",
      "[--session <id>]",
      ["--session"],
    ),
    levelOf(
      "close",
      "close the requests of a decision",
      "--kind accepted|superseded --ids \"<id1,id2>\" [--reason \"<reason>\"]",
      ["--session", "--kind", "--ids", "--reason"],
    ),
  ],
)
