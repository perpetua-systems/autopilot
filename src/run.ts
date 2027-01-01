import { Cause, Clock, Console, Effect, Exit, Option } from "effect"
import { Agent, type Review } from "./agent.ts"
import { Checks } from "./checks.ts"
import type { Config } from "./config.ts"
import { Git } from "./git.ts"
import { GitHub, type Issue } from "./github.ts"
import { Lock } from "./lock.ts"
import { RunLog, type RunRecord } from "./runlog.ts"

// Exact, so that a person's own exp/... branch doesn't hold Autopilot up.
const AUTOPILOT_BRANCH = /^exp\/\d+-\d{8}T\d{6}Z$/

// Under an hour, because that is how long the GitHub token lasts.
const RUN_MINUTES = 55

/** How many rounds of checks and review a change gets before a person has to look at it. */
const MAX_REVIEWS = 5

type Result = Pick<RunRecord, "outcome" | "pr" | "summary">

/** Every error a run can fail with. Typecheck fails when one is missing. */
const OUTCOMES = {
  AgentError: "failed",
  CommandError: "failed",
  BudgetError: "aborted_budget",
  TimeoutError: "aborted_timeout",
} as const

/** Because an agent or a check that hangs would keep the lock. */
const withTimeout = Effect.timeoutOrElse({
  duration: `${RUN_MINUTES} minutes`,
  orElse: () => Effect.fail(new Cause.TimeoutError(`The run did not finish within ${RUN_MINUTES} minutes.`)),
})

/** Keeps text with several lines inside its list item. */
const indent = (text: string) => text.replaceAll("\n", "\n     ")

const section = (title: string, findings: ReadonlyArray<string>) =>
  `**${title} (${findings.length})**\n\n${findings.map((finding, i) => `${i + 1}. ${finding}`).join("\n") || "None."}`

/** The one template for every review. `result` is the output of a failed check if there was nothing to review yet. */
const reviewText = (round: number, result: Review | string) => {
  const failed = typeof result === "string"
  const mustFix = failed ? ["**Make the failed check pass**"] : result.mustFix.map(({ title, location, problem, example, fix }) =>
    `**${title}** (\`${location}\`)
   - **Problem:** ${indent(problem)}
   - **Example:** ${indent(example)}
   - **Fix:** ${indent(fix)}`)
  const suggestions = failed ? [] : result.suggestions.map(({ title, location, suggestion }) =>
    `**${title}** (\`${location}\`): ${indent(suggestion)}`)
  return [
    `### Review ${round}: ${mustFix.length === 0 ? "approved" : "changes needed"}`,
    failed ? "A check failed, so the reviewer hasn't read this version." : result.summary,
    `**Checks:** ${failed ? `failed\n\n\`\`\`\`\n${result}\n\`\`\`\`` : "formatting, lint and tests passed"}`,
    section("Must be fixed", mustFix),
    section("Suggestions", suggestions),
  ].join("\n\n")
}

export const run = Effect.fn("run")(function* ({ config, instructions, planInstructions, reviewInstructions, roadmap, dryRun }: {
  config: Config
  instructions: string
  planInstructions: string
  reviewInstructions: string
  roadmap: string
  dryRun: boolean
}) {
  const gitHub = yield* GitHub
  const git = yield* Git
  const agent = yield* Agent
  const checks = yield* Checks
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
  const atMost = spent + config.infraMonthlyUsd + config.runCapUsd + config.planCapUsd + config.reviewCapUsd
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
  const withIssue = (instructions: string, issue: Issue) =>
    `${instructions.trim()}\n\n# Issue #${issue.number}: ${issue.title}\n\n${issue.body.trim()}`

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
    const [{ model, effort }, cap, prompt] = readyIssue === undefined
      ? [config.models.plan, config.planCapUsd, yield* planPrompt]
      : [config.models.code, config.runCapUsd, withIssue(instructions, readyIssue)]
    yield* Console.log(`Agent: ${model} at ${effort} effort, at most $${cap}`)
    yield* Console.log(`Prompt:\n\n${prompt}\n`)
    yield* Console.log("Dry run: nothing was changed.")
    return
  }

  // Kept out here because a later step can still fail after the agent has spent money.
  const costUsd = { plan: 0, code: 0, review: 0 }
  /** What is left of a cap that several calls share. */
  const budget = (kind: keyof typeof costUsd, capUsd: number) => {
    const before = costUsd[kind]
    return { maxBudgetUsd: Math.max(capUsd - before, 0.01), onCost: (usd: number) => void (costUsd[kind] = before + usd) }
  }
  // Stays unset when planning ends without an issue.
  let started: { issue: number; branch: string } | undefined
  let openedPr: number | undefined

  const planIssue = Effect.gen(function* () {
    const item = yield* agent.plan({
      cwd: yield* git.checkout(`plan-${runId}`),
      prompt: yield* planPrompt,
      ...config.models.plan,
      ...budget("plan", config.planCapUsd),
    })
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

  /** Lets the reviewer and the coder take turns until the change can be merged. Returns false if a person has to look at it. */
  const reviewAndMerge = Effect.fnUntraced(function* ({ issue, branch, cwd, pr, pushed }: {
    issue: Issue
    branch: string
    cwd: string
    pr: number
    /** The pull request's last commit. */
    pushed: string
  }) {
    const comment = (body: string) => gitHub.commentOnPr(pr, body)
    const leaveOpen = Effect.fnUntraced(function* (reason: string) {
      yield* Console.log(`Not merged: ${reason}`)
      yield* comment(`Autopilot didn't merge this: ${reason} It starts nothing new until this pull request is merged or closed.`)
      return false
    })

    let earlier = ""
    for (let round = 1; ; round++) {
      const result = (yield* checks.run(cwd)) ?? (yield* agent.review({
        cwd,
        prompt: `${withIssue(reviewInstructions, issue)}${earlier}\n\n# Change\n\n${yield* git.diff}`,
        ...config.models.review,
        ...budget("review", config.reviewCapUsd),
      }))
      const findings = reviewText(round, result)
      yield* comment(findings)
      if (typeof result !== "string" && result.mustFix.length === 0) {
        yield* gitHub.mergePr(pr, pushed)
        yield* Console.log("Approved and merged.")
        return true
      }
      if (round === MAX_REVIEWS) return yield* leaveOpen(`problems are left after ${MAX_REVIEWS} reviews.`)

      const reply = yield* agent.run({
        cwd,
        prompt: `${withIssue(instructions, issue)}\n\n# Findings\n\nThe change for this issue is already on the current branch. See it with \`git diff origin/main\`. Fix what must be fixed below and nothing else. Suggestions are optional. If a finding is wrong, leave that code alone and say why. End with a short summary of what you fixed.\n\n${findings}`,
        ...config.models.code,
        ...budget("code", config.runCapUsd),
      })
      yield* comment(`### Coder\n\n${reply}`)
      if (!(yield* git.commit(`Fix review findings (#${issue.number})`, `origin/${branch}`))) {
        return yield* leaveOpen("the coder changed nothing.")
      }
      pushed = yield* git.push(branch)
      // Not for a failed check: the reviewer is less strict once there is an earlier review.
      if (typeof result !== "string") earlier += `\n\n# Earlier review\n\n${findings}\n\n### Coder\n\n${reply}`
    }
  })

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
      prompt: withIssue(instructions, issue),
      ...config.models.code,
      ...budget("code", config.runCapUsd),
    })

    if (!(yield* git.commit(`${issue.title} (#${issue.number})`))) {
      yield* Console.log("The agent changed nothing, so there is no pull request.")
      return { outcome: "no_changes", pr: null, summary } satisfies Result
    }
    const pushed = yield* git.push(branch)
    const pr = yield* gitHub.openPr({
      branch,
      title: issue.title,
      body: `Closes #${issue.number}\n${parent === undefined ? "" : `Closes #${parent}\n`}\n${summary}`,
    })
    openedPr = pr.number
    yield* Console.log(`Opened ${pr.url}`)
    const merged = yield* reviewAndMerge({ issue, branch, cwd, pr: pr.number, pushed })
    return { outcome: merged ? "merged" : "pr_opened", pr: pr.number, summary } satisfies Result
  }).pipe(Effect.scoped, withTimeout)

  const finish = Effect.fnUntraced(function* (exit: Exit.Exit<Result, Effect.Error<typeof work>>) {
    const { outcome, pr, summary }: Result = Exit.isSuccess(exit) ? exit.value : {
      // An interruption or a defect has no typed error.
      outcome: Option.match(Cause.findErrorOption(exit.cause), {
        onNone: () => "failed",
        onSome: (error) => OUTCOMES[error._tag],
      }),
      pr: openedPr ?? null,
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
      cost_usd: costUsd.plan + costUsd.code + costUsd.review,
      duration_s: Math.round(((yield* Clock.currentTimeMillis) - startedMs) / 1000),
      model: (started === undefined ? config.models.plan : config.models.code).model,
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
    const report = pr !== null
      ? Exit.isSuccess(exit) ? Effect.void : gitHub.commentOnPr(pr, `Autopilot stopped before it could merge this (run ${runId}).\n\n${summary}\n\nIt starts nothing new until this pull request is merged or closed.`)
      : started === undefined ? Effect.void : reportNoPr(started.issue)
    // The record holds the cost, so it is written even when GitHub can't be reached.
    yield* report.pipe(Effect.onExit(() => record))
  })

  yield* work.pipe(Effect.onExit(finish))
}, Effect.scoped)
