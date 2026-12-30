import { Cause, Clock, Console, Effect, Exit, Option } from "effect"
import { Agent } from "./agent.ts"
import type { Config } from "./config.ts"
import { Git } from "./git.ts"
import { GitHub } from "./github.ts"
import { Lock } from "./lock.ts"
import { RunLog, type RunRecord } from "./runlog.ts"

// Exact, so that a person's own exp/... branch doesn't hold Autopilot up.
const AUTOPILOT_BRANCH = /^exp\/\d+-\d{8}T\d{6}Z$/

const AGENT_MINUTES = 60

type Result = Pick<RunRecord, "outcome" | "pr" | "summary">

/** Every error a run can fail with. Typecheck fails when one is missing. */
const OUTCOMES = {
  AgentError: "failed",
  CommandError: "failed",
  BudgetError: "aborted_budget",
  TimeoutError: "aborted_timeout",
} as const

export const run = Effect.fn("run")(function* ({ config, instructions, dryRun }: {
  config: Config
  instructions: string
  dryRun: boolean
}) {
  const gitHub = yield* GitHub
  const git = yield* Git
  const agent = yield* Agent
  const runLog = yield* RunLog
  const lock = yield* Lock

  // Before the log is read, so that the budget includes a run that is just ending.
  if (dryRun ? yield* lock.isHeld : !(yield* lock.acquire)) {
    yield* Console.log("Skipped: another run is still in progress.")
    return
  }

  const startedMs = yield* Clock.currentTimeMillis
  const startedAt = new Date(startedMs).toISOString().replace(/\.\d+/, "")

  const month = startedAt.slice(0, 7) // for example 2026-12
  const spent = (yield* runLog.records)
    .filter((record) => record.started_at.startsWith(month))
    .reduce((sum, record) => sum + record.cost_usd, 0)
  const atMost = spent + config.infraMonthlyUsd + config.runCapUsd + config.planCapUsd
  yield* Console.log(`Budget: $${spent.toFixed(2)} spent on Claude in ${month}`)
  if (atMost > config.monthlyCapUsd) {
    yield* Console.log(
      `Skipped: with infrastructure and this run, the month could reach $${atMost.toFixed(2)}, over the $${config.monthlyCapUsd} cap.`,
    )
    return
  }

  const openPr = (yield* gitHub.openPrs)
    .find((pr) => !pr.isCrossRepository && AUTOPILOT_BRANCH.test(pr.headRefName))
  if (openPr !== undefined) {
    yield* Console.log(`Skipped: Autopilot's last pull request is still open: ${openPr.url}`)
    return
  }

  const issue = yield* gitHub.oldestReadyIssue
  if (issue === undefined) {
    yield* Console.log("No open issue is labelled `ready`. Nothing to do.")
    return
  }

  const runId = startedAt.replace(/[-:]/g, "")
  const branch = `exp/${issue.number}-${runId}`
  const prompt = `${instructions.trim()}\n\n# Issue #${issue.number}: ${issue.title}\n\n${issue.body}`

  yield* Console.log(`Issue #${issue.number}: ${issue.title}`)
  yield* Console.log(`Branch: ${branch}`)
  if (dryRun) {
    yield* Console.log(`Agent: ${config.model}, at most $${config.runCapUsd} and ${AGENT_MINUTES} minutes`)
    yield* Console.log(`Prompt:\n\n${prompt}\n`)
    yield* Console.log("Dry run: nothing was changed.")
    return
  }

  // Kept out here because a later step can still fail after the agent has spent money.
  let costUsd = 0

  const work = Effect.gen(function* () {
    yield* gitHub.setLabel(issue.number, "in-progress")
    const cwd = yield* git.checkout(branch)
    const summary = yield* agent.run({
      cwd,
      prompt,
      model: config.model,
      maxBudgetUsd: config.runCapUsd,
      onCost: (usd) => (costUsd = usd),
    }).pipe(Effect.timeoutOrElse({
      duration: `${AGENT_MINUTES} minutes`,
      orElse: () => Effect.fail(new Cause.TimeoutError(`The agent did not finish within ${AGENT_MINUTES} minutes.`)),
    }))

    if (!(yield* git.commit(`${issue.title} (#${issue.number})`))) {
      yield* Console.log("The agent changed nothing, so there is no pull request.")
      return { outcome: "no_changes", pr: null, summary } satisfies Result
    }
    yield* git.push(branch)
    const pr = yield* gitHub.openPr({
      branch,
      title: issue.title,
      body: `Closes #${issue.number}\n\n${summary}`,
    })
    yield* Console.log(`Opened ${pr.url}`)
    return { outcome: "pr_opened", pr: pr.number, summary } satisfies Result
  })

  const finish = Effect.fnUntraced(function* (exit: Exit.Exit<Result, Effect.Error<typeof work>>) {
    const { outcome, pr, summary }: Result = Exit.isSuccess(exit) ? exit.value : {
      // An interruption or a defect has no typed error.
      outcome: Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "failed",
        onSome: (error) => OUTCOMES[error._tag],
      }),
      pr: null,
      summary: Cause.hasInterruptsOnly(exit.cause)
        ? "The run was stopped before it finished."
        : String(Cause.squash(exit.cause)),
    }
    const record = runLog.append({
      id: runId,
      started_at: startedAt,
      issue: issue.number,
      branch,
      pr,
      outcome,
      cost_usd: costUsd,
      duration_s: Math.round(((yield* Clock.currentTimeMillis) - startedMs) / 1000),
      model: config.model,
      summary,
    })
    const reportNoPr = Effect.gen(function* () {
      yield* gitHub.setLabel(issue.number, "failed")
      const reason = outcome === "no_changes" ? `The agent changed nothing. It said:\n\n${summary}` : summary
      yield* gitHub.comment(
        issue.number,
        `Autopilot opened no pull request (run ${runId}).\n\n${reason}\n\nTo try again, add the \`ready\` label.`,
      )
    })
    // The record holds the cost, so it is written even when GitHub can't be reached.
    yield* (pr === null ? reportNoPr : Effect.void).pipe(Effect.onExit(() => record))
  })

  yield* work.pipe(Effect.scoped, Effect.onExit(finish))
}, Effect.scoped)
