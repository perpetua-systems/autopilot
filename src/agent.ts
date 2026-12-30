import { query, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { Context, Effect, Layer, Schema } from "effect"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
}) {}

/** The agent reached `maxBudgetUsd`. */
export class BudgetError extends Schema.TaggedError<BudgetError>()("BudgetError", {
  message: Schema.String,
}) {}

export class Agent extends Context.Service<Agent, {
  /** Returns the agent's final message, a summary of what it changed. */
  readonly run: (options: {
    cwd: string
    prompt: string
    model: string
    maxBudgetUsd: number
    /** Gets the cost so far, also when the run fails or is interrupted. */
    onCost: (usd: number) => void
  }) => Effect.Effect<string, AgentError | BudgetError>
}>()("autopilot/Agent") {}

/** Reads a query to its end and returns its final message, or throws the reason there is none. */
export const readResult = async (messages: AsyncIterable<SDKMessage>, onCost: (usd: number) => void) => {
  let result: SDKResultMessage | undefined
  // ponytail: never reported if the agent dies before its first result, so that spend goes unrecorded.
  let costUsd = 0
  try {
    for await (const message of messages) {
      if (message.type !== "result") continue
      result = message
      // The total is cumulative, but a crash can report it as 0.
      costUsd = Math.max(costUsd, message.total_cost_usd)
      onCost(costUsd)
    }
  } catch (error) {
    // After an error result the SDK also throws. The result says more, so prefer it.
    if (result === undefined) throw error
  }
  if (result === undefined) throw new Error("the agent ended without a result")
  if (result.subtype !== "success") {
    const message = [result.subtype, ...result.errors].join(": ")
    throw result.subtype === "error_max_budget_usd" ? new BudgetError({ message }) : new AgentError({ message })
  }
  // A failed API request ends in "success" with is_error set.
  if (result.is_error) {
    throw new AgentError({ message: result.result || "the agent's API request failed" })
  }
  return result.result
}

export const agentLive = Layer.succeed(Agent, {
  run: ({ cwd, prompt, model, maxBudgetUsd, onCost }) =>
    Effect.callback((resume) => {
      const abortController = new AbortController()
      const messages = query({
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
      })
      const ended = readResult(messages, onCost).then(
        (summary) => resume(Effect.succeed(summary)),
        (cause) =>
          resume(Effect.fail(
            cause instanceof AgentError || cause instanceof BudgetError
              ? cause
              : new AgentError({ message: cause instanceof Error ? cause.message : String(cause) }),
          )),
      )
      // Runs on a timeout or a signal. Aborting loses the cost, so first ask the agent to stop and report it.
      return Effect.promise(async () => {
        const abort = () => abortController.abort()
        const giveUp = setTimeout(abort, 10_000)
        messages.interrupt().catch(abort)
        await ended
        clearTimeout(giveUp)
      })
    }),
})
