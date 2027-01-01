import { Cause, Clock, Console, Effect, Exit, Option } from "effect"
import { Agent } from "./agent.ts"
import type { Config } from "./config.ts"
import { Git } from "./git.ts"
import { GitHub, type Issue } from "./github.ts"
import { Lock } from "./lock.ts"
import { RunLog, type RunRecord } from "./runlog.ts"

// Exact, so that a person's own exp/... branch doesn't hold Autopilot up.
const AUTOPILOT_BRANCH = /^exp\/\d+-\d{8}T\d{6}Z$/

// Together under an hour, because that is how long the GitHub token lasts.
const PLAN_MINUTES = 10
const CODE_MINUTES = 45

type Result = Pick<RunRecord, "outcome" | "pr" | "summary">

/** Every error a run can fail with. Typecheck fails when one is missing. */
const OUTCOMES = {
  AgentError: "failed",
  CommandError: "failed",
  BudgetError: "aborted_budget",
  TimeoutError: "aborted_timeout",
} as const

/** On each Claude call, because one that hangs would keep the lock. */
const withTimeout = (minutes: number) => Effect.timeoutOrElse({
  duration: `${minutes} minutes`,
  orElse: () => Effect.fail(new Cause.TimeoutError(`The agent did not finish within ${minutes} minutes.`)),
})

export const run = Effect.fn("run")(function* ({ config, instructions, planInstructions, roadmap, dryRun }: {
  config: Config
  instructions: string
  planInstructions: string
  roadmap: string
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

  const runId = startedAt.replace(/[-:]/g, "")
  const branchFor = (issue: Issue) => `exp/${issue.number}-${runId}`
  const promptFor = (issue: Issue) =>
    `${instructions.trim()}\n\n# Issue #${issue.number}: ${issue.title}\n\n${issue.body}`

  const readyIssues = yield* gitHub.readyIssues
  const readyIssue = readyIssues.find((issue) => !issue.blocked)
  if (readyIssue === undefined && readyIssues.length > 0) {
    const waiting = readyIssues.map(({ number }) => `#${number}`).join(", ")
    yield* Console.log(`Skipped: every \`ready\` issue is blocked by an open one: ${waiting}`)
    return
  }
  // Without the taken issues, a task that failed would be planned and paid for again on every run.
  const planPrompt = Effect.map(gitHub.takenIssues, (issues) => {
    const taken = issues.map(({ number, title }) => `- #${number}: ${title}`).join("\n") || "None."
    return `${planInstructions.trim()}\n\n${roadmap.trim()}\n\n# Taken issues\n\n${taken}`
  })
  if (readyIssue === undefined) yield* Console.log("No open issue is labelled `ready`, so Claude plans the next item in ROADMAP.md.")

  if (dryRun) {
    if (readyIssue !== undefined) {
      yield* Console.log(`Issue #${readyIssue.number}: ${readyIssue.title}`)
      yield* Console.log(`Branch: ${branchFor(readyIssue)}`)
    }
    const [model, cap, minutes, prompt] = readyIssue === undefined
      ? [config.planModel, config.planCapUsd, PLAN_MINUTES, yield* planPrompt]
      : [config.model, config.runCapUsd, CODE_MINUTES, promptFor(readyIssue)]
    yield* Console.log(`Agent: ${model}, at most $${cap} and ${minutes} minutes`)
    yield* Console.log(`Prompt:\n\n${prompt}\n`)
    yield* Console.log("Dry run: nothing was changed.")
    return
  }

  // Kept out here because a later step can still fail after the agent has spent money.
  let costUsd = 0
  const addCost = () => {
    const before = costUsd
    return (usd: number) => void (costUsd = before + usd)
  }
  // Stays unset when planning ends without an issue.
  let started: { issue: number; branch: string } | undefined

  const planIssue = Effect.gen(function* () {
    const item = yield* agent.plan({
      cwd: yield* git.checkout(`plan-${runId}`),
      prompt: yield* planPrompt,
      model: config.planModel,
      maxBudgetUsd: config.planCapUsd,
      onCost: addCost(),
    }).pipe(withTimeout(PLAN_MINUTES))
    if (item === null) return undefined
    const { title, body, tasks } = item
    // A single task needs no parent.
    const parent = tasks.length > 1 ? (yield* gitHub.openIssue({ title, body, ready: false })).number : undefined
    const issues: Array<Issue> = []
    for (const task of tasks) {
      issues.push(yield* gitHub.openIssue({ ...task, ready: true, parent, blockedBy: issues.at(-1)?.number }))
    }
    return issues[0]
  }).pipe(Effect.scoped)

  const work = Effect.gen(function* () {
    const issue = readyIssue ?? (yield* planIssue)
    if (issue === undefined) {
      const summary = "No task to plan: everything in ROADMAP.md is done, taken, or waiting for a taken issue."
      yield* Console.log(summary)
      return { outcome: "no_changes", pr: null, summary } satisfies Result
    }
    const branch = branchFor(issue)
    started = { issue: issue.number, branch }
    yield* Console.log(`Issue #${issue.number}: ${issue.title}`)
    yield* Console.log(`Branch: ${branch}`)

    yield* gitHub.setLabel(issue.number, "in-progress")
    const parent = yield* gitHub.parentToClose(issue.number)
    const cwd = yield* git.checkout(branch)
    const summary = yield* agent.run({
      cwd,
      prompt: promptFor(issue),
      model: config.model,
      maxBudgetUsd: config.runCapUsd,
      onCost: addCost(),
    }).pipe(withTimeout(CODE_MINUTES))

    if (!(yield* git.commit(`${issue.title} (#${issue.number})`))) {
      yield* Console.log("The agent changed nothing, so there is no pull request.")
      return { outcome: "no_changes", pr: null, summary } satisfies Result
    }
    yield* git.push(branch)
    const pr = yield* gitHub.openPr({
      branch,
      title: issue.title,
      body: `Closes #${issue.number}\n${parent === undefined ? "" : `Closes #${parent}\n`}\n${summary}`,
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
      issue: started?.issue ?? null,
      branch: started?.branch ?? null,
      pr,
      outcome,
      cost_usd: costUsd,
      duration_s: Math.round(((yield* Clock.currentTimeMillis) - startedMs) / 1000),
      model: started === undefined ? config.planModel : config.model,
      summary,
    })
    const reportNoPr = Effect.fnUntraced(function* (issue: number) {
      yield* gitHub.setLabel(issue, "failed")
      const reason = outcome === "no_changes" ? `The agent changed nothing. It said:\n\n${summary}` : summary
      yield* gitHub.comment(
        issue,
        `Autopilot opened no pull request (run ${runId}).\n\n${reason}\n\nTo try again, add the \`ready\` label.`,
      )
    })
    // The record holds the cost, so it is written even when GitHub can't be reached.
    yield* (pr === null && started !== undefined ? reportNoPr(started.issue) : Effect.void).pipe(Effect.onExit(() => record))
  })

  yield* work.pipe(Effect.scoped, Effect.onExit(finish))
}, Effect.scoped)
