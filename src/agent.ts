import { query, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { Context, Effect, Layer, Schema } from "effect"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
  /** What the run cost before it failed. */
  costUsd: Schema.Finite,
}) {}

export type AgentResult = {
  /** The agent's final message, a summary of what it changed. */
  summary: string
  costUsd: number
}

export class Agent extends Context.Service<Agent, {
  readonly run: (options: {
    cwd: string
    prompt: string
    model: string
    maxBudgetUsd: number
  }) => Effect.Effect<AgentResult, AgentError>
}>()("autopilot/Agent") {}

/** Reads a query to its end and returns its result, or throws the reason there is none. */
export const readResult = async (messages: AsyncIterable<SDKMessage>): Promise<AgentResult> => {
  let result: SDKResultMessage | undefined
  // ponytail: stays 0 if the agent dies before its first result, so that spend goes unrecorded.
  let costUsd = 0
  try {
    for await (const message of messages) {
      if (message.type !== "result") continue
      result = message
      // The total is cumulative, but a crash can report it as 0.
      costUsd = Math.max(costUsd, message.total_cost_usd)
    }
  } catch (error) {
    // After an error result the SDK also throws. The result says more, so prefer it.
    if (result === undefined) throw error
  }
  if (result === undefined) throw new Error("the agent ended without a result")
  if (result.subtype !== "success") {
    throw new AgentError({ message: [result.subtype, ...result.errors].join(": "), costUsd })
  }
  // A failed API request ends in "success" with is_error set.
  if (result.is_error) {
    throw new AgentError({ message: result.result || "the agent's API request failed", costUsd })
  }
  return { summary: result.result, costUsd }
}

export const agentLive = Layer.succeed(Agent, {
  run: ({ cwd, prompt, model, maxBudgetUsd }) =>
    Effect.tryPromise({
      try: (signal) => {
        const abortController = new AbortController()
        signal.addEventListener("abort", () => abortController.abort())
        return readResult(query({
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
      catch: (cause) =>
        cause instanceof AgentError
          ? cause
          : new AgentError({ message: cause instanceof Error ? cause.message : String(cause), costUsd: 0 }),
    }),
})
