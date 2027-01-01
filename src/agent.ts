import { type Options, query, type SDKMessage, type SDKResultMessage } from "@anthropic-ai/claude-agent-sdk"
import { Context, Effect, Layer, Schema } from "effect"
import type { ModelSettings } from "./config.ts"

export class AgentError extends Schema.TaggedError<AgentError>()("AgentError", {
  message: Schema.String,
}) {}

/** The agent reached `maxBudgetUsd`. */
export class BudgetError extends Schema.TaggedError<BudgetError>()("BudgetError", {
  message: Schema.String,
}) {}

type AgentOptions = ModelSettings & {
  cwd: string
  prompt: string
  maxBudgetUsd: number
  /** Gets the cost so far, also when the agent fails or is interrupted. */
  onCost: (usd: number) => void
}

const text = { title: Schema.NonEmptyString, body: Schema.NonEmptyString }
const Plan = Schema.Struct({
  item: Schema.NullOr(Schema.Struct({
    ...text,
    /** In the order they have to be done. */
    tasks: Schema.Array(Schema.Struct(text)).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  })),
})
export type PlannedItem = NonNullable<typeof Plan.Type["item"]>

const Review = Schema.Struct({
  summary: Schema.NonEmptyString,
  /** The change is approved when this is empty. */
  mustFix: Schema.Array(Schema.Struct({
    title: Schema.NonEmptyString,
    location: Schema.NonEmptyString,
    problem: Schema.NonEmptyString,
    example: Schema.NonEmptyString,
    fix: Schema.NonEmptyString,
  })),
  suggestions: Schema.Array(Schema.Struct({
    title: Schema.NonEmptyString,
    location: Schema.NonEmptyString,
    suggestion: Schema.NonEmptyString,
  })),
})
export type Review = typeof Review.Type

export class Agent extends Context.Service<Agent, {
  /** Returns the agent's final message, a summary of what it changed. */
  readonly run: (options: AgentOptions) => Effect.Effect<string, AgentError | BudgetError>
  /** Splits the next roadmap item into tasks without changing anything. Returns null if there is none. */
  readonly plan: (options: AgentOptions) => Effect.Effect<PlannedItem | null, AgentError | BudgetError>
  /** Reviews a change without changing anything. */
  readonly review: (options: AgentOptions) => Effect.Effect<Review, AgentError | BudgetError>
}>()("autopilot/Agent") {}

/** Reads a query to its end and returns its result, or throws the reason it failed. */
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
  return result
}

const ask = (
  { cwd, prompt, model, effort, maxBudgetUsd, onCost }: AgentOptions,
  options: Pick<Options, "tools" | "outputFormat">,
) =>
  Effect.callback<Awaited<ReturnType<typeof readResult>>, AgentError | BudgetError>((resume) => {
    const abortController = new AbortController()
    const messages = query({
      prompt,
      options: {
        abortController,
        cwd,
        model,
        effort,
        maxBudgetUsd,
        systemPrompt: { type: "preset", preset: "claude_code" },
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        // Ignore the settings, hooks and MCP servers of whoever runs Autopilot.
        settingSources: [],
        strictMcpConfig: true,
        ...options,
      },
    })
    const ended = readResult(messages, onCost).then(
      (result) => resume(Effect.succeed(result)),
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
  })

/** Asks an agent that can only read, and returns its answer in this shape. */
const askFor = <A>(schema: Schema.Codec<A, unknown>, options: AgentOptions) =>
  ask(options, {
    tools: ["Read", "Glob", "Grep"],
    outputFormat: { type: "json_schema", schema: { ...Schema.toJsonSchemaDocument(schema).schema } },
  }).pipe(
    Effect.flatMap((result) => Schema.decodeUnknownEffect(schema)(result.structured_output)),
    Effect.catchTag("SchemaError", (error) => Effect.fail(new AgentError({ message: error.message }))),
  )

export const agentLive = Layer.succeed(Agent, {
  run: (options) =>
    ask(options, { tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"] }).pipe(
      Effect.map((result) => result.result),
    ),
  plan: (options) => askFor(Plan, options).pipe(Effect.map((plan) => plan.item)),
  review: (options) => askFor(Review, options),
})
