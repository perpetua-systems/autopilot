import { query, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { Context, Effect, Layer, Schema } from "effect"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
}) {}

export class Agent extends Context.Service<Agent, {
  /** Returns the agent's final message, a summary of what it changed. */
  readonly run: (options: {
    cwd: string
    prompt: string
    model: string
    maxBudgetUsd: number
  }) => Effect.Effect<string, AgentError>
}>()("autopilot/Agent") {}

/** Reads a query to its end and returns the summary, or throws the reason there is none. */
export const readSummary = async (messages: AsyncIterable<SDKMessage>) => {
  let result: SDKResultMessage | undefined
  try {
    for await (const message of messages) {
      if (message.type === "result") result = message
    }
  } catch (error) {
    // After an error result the SDK also throws. The result says more, so prefer it.
    if (result === undefined) throw error
  }
  if (result === undefined) throw new Error("the agent ended without a result")
  if (result.subtype !== "success") throw new Error([result.subtype, ...result.errors].join(": "))
  // A failed API request ends in "success" with is_error set.
  if (result.is_error) throw new Error(result.result || "the agent's API request failed")
  return result.result
}

export const agentLive = Layer.succeed(Agent, {
  run: ({ cwd, prompt, model, maxBudgetUsd }) =>
    Effect.tryPromise({
      try: (signal) => {
        const abortController = new AbortController()
        signal.addEventListener("abort", () => abortController.abort())
        return readSummary(query({
          prompt,
          options: {
            abortController,
            cwd,
            model,
            maxBudgetUsd,
            systemPrompt: { type: "preset", preset: "claude_code" },
            permissionMode: "bypassPermissions",
            allowDangerouslySkipPermissions: true,
            tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
            // Ignore the settings, hooks and MCP servers of whoever runs Autopilot.
            settingSources: [],
            strictMcpConfig: true,
          },
        }))
      },
      catch: (cause) => new AgentError({ message: cause instanceof Error ? cause.message : String(cause) }),
    }),
})
