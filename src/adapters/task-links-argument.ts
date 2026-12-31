import {
  TASK_LINK_KEY_MAX_LENGTH,
  TASK_LINK_KEY_PATTERN,
  TASK_LINK_KINDS,
  TASK_LINK_LABEL_MAX_LENGTH,
  TASK_LINK_STATES,
  TASK_LINK_URL_MAX_LENGTH,
} from "../core/task-link-rules.js"

/** Shared MCP/tool JSON schema for upserting external task links on `update_task` (`SRQ-RAT-229`). */
export const TASK_UPSERT_LINKS_SCHEMA = {
  type: "array",
  description: "Upsert external task links by key (max 20 per task).",
  items: {
    type: "object",
    additionalProperties: false,
    properties: {
      key: { type: "string", pattern: TASK_LINK_KEY_PATTERN, maxLength: TASK_LINK_KEY_MAX_LENGTH },
      kind: { type: "string", enum: [...TASK_LINK_KINDS] },
      label: { type: "string", maxLength: TASK_LINK_LABEL_MAX_LENGTH },
      url: { type: "string", maxLength: TASK_LINK_URL_MAX_LENGTH },
      state: { type: "string", enum: [...TASK_LINK_STATES] },
    },
    required: ["key", "kind", "label", "url"],
  },
}

/** Shared MCP/tool JSON schema for removing external task links by key on `update_task` (`SRQ-RAT-229`). */
export const TASK_REMOVE_LINK_KEYS_SCHEMA = {
  type: "array",
  description: "Remove external task links by key.",
  items: { type: "string", pattern: TASK_LINK_KEY_PATTERN, maxLength: TASK_LINK_KEY_MAX_LENGTH },
}
