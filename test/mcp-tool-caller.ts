/** Calls a tool of rattorney the way an agent does: over MCP, with the real handler. */
import { handleRattorneyMcpRequest, RequestContractEngine, type Store, WorkEngine } from "../src/index.js"

export interface ToolAnswer {
  /** Whether the call was refused, by the tool or before it ran. */
  readonly refused: boolean
  /** The answer as the agent reads it. */
  readonly text: string
}

export async function callTool(
  store: Store,
  name: string,
  args: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ToolAnswer> {
  const work = new WorkEngine(store, undefined, { env })
  const response = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    {
      engine: new RequestContractEngine(store, work),
      store,
      work,
      defaultSession: "ses_default",
      env,
      warn: () => {},
    },
  )
  if (response?.error) return { refused: true, text: response.error.message }
  const result = response?.result as { content?: Array<{ text?: string }>; isError?: boolean } | undefined
  return { refused: result?.isError === true, text: result?.content?.[0]?.text ?? "" }
}
