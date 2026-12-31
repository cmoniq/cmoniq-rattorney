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
      "--session <id> [--request <id>] [--question \"<question>\"] [--blocked-path \"<path>\"] [--on-no-reply '<json>'] [--json '<json>' | --stdin]",
      ["--session", "--request", "--question", "--blocked-path", "--on-no-reply", "--json", "--stdin"],
    ),
    levelOf(
      "question",
      "ask the question of a request",
      "--session <id> [--request <id>] [--question \"<question>\"] [--blocked-path \"<path>\"] [--on-no-reply '<json>'] [--json '<json>' | --stdin]",
      ["--session", "--request", "--question", "--blocked-path", "--on-no-reply", "--json", "--stdin"],
    ),
    levelOf(
      "validation",
      "record the verdict of a request",
      "--session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result \"<result>\"] [--evidence \"<evidence>\"] [--on-no-reply '<json>'] [--paths \"<a,b>\"] [--repo <dir>]",
      ["--session", "--request", "--verdict", "--expected-result", "--evidence", "--on-no-reply", "--paths", "--repo"],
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
      "[--session <id>] [--json]",
      ["--session", "--json", "--as-json"],
    ),
    levelOf(
      "session",
      "the messages of a session: the governing message, and each part an option names",
      `[--session <id>] ${MESSAGE_VIEW_USAGE} [--json]`,
      ["--session", ...MESSAGE_VIEW_OPTIONS.map((option) => `--${option}`), "--json", "--as-json"],
    ),
    levelOf(
      "thread",
      "the continuation of a request",
      "[--session <id>] (<id> | --request <id>) [--json]",
      ["--session", "--request", "--json", "--as-json"],
    ),
    levelOf(
      "open",
      "the requests that are in progress",
      "[--session <id>] [--triage] [--json]",
      ["--session", "--triage", "--json", "--as-json"],
    ),
    levelOf(
      "close",
      "close the requests of a decision",
      "--kind accepted|superseded --ids \"<id1,id2>\" [--reason \"<reason>\"]",
      ["--session", "--kind", "--ids", "--reason"],
    ),
    levelOf(
      "hold",
      "manage request holds (recorded facts awaiting developer answers)",
      "<add|lift|list> [options]",
      [],
      [
        levelOf(
          "add",
          "record an open request hold on a request",
          "--operation \"<operation>\" [--request <id>] [--session <id>]",
          ["--session", "--request", "--operation"],
        ),
        levelOf(
          "lift",
          "lift an open request hold with a developer answer and provenance",
          "--request <id> --operation \"<operation>\" --answer \"<text>\" [--message <msg-id> | --approval <approval-id> [--task <task-id>]] [--session <id>]",
          ["--session", "--request", "--operation", "--answer", "--message", "--approval", "--task"],
        ),
        levelOf(
          "list",
          "list open (or all) request holds",
          "[--session <id>] [--task <id>] [--all] [--json]",
          ["--session", "--task", "--all", "--json", "--as-json"],
        ),
      ],
    ),
  ],
)
