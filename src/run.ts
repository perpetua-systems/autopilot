import { Clock, Console, Effect } from "effect"
import { Agent } from "./agent.ts"
import type { Config } from "./config.ts"
import { Git } from "./git.ts"
import { GitHub } from "./github.ts"

export const run = Effect.fn("run")(function* ({ config, instructions, dryRun }: {
  config: Config
  instructions: string
  dryRun: boolean
}) {
  const gitHub = yield* GitHub
  const git = yield* Git
  const agent = yield* Agent

  const issue = yield* gitHub.oldestReadyIssue
  if (issue === undefined) {
    yield* Console.log("No open issue is labelled `ready`. Nothing to do.")
    return
  }

  const now = new Date(yield* Clock.currentTimeMillis)
  const runId = now.toISOString().replace(/[-:]|\.\d+/g, "")
  const branch = `exp/${issue.number}-${runId}`
  const prompt = `${instructions.trim()}\n\n# Issue #${issue.number}: ${issue.title}\n\n${issue.body}`

  yield* Console.log(`Issue #${issue.number}: ${issue.title}`)
  yield* Console.log(`Branch: ${branch}`)
  if (dryRun) {
    yield* Console.log(`Agent: ${config.model}, at most $${config.runCapUsd}`)
    yield* Console.log(`Prompt:\n\n${prompt}\n`)
    yield* Console.log("Dry run: nothing was changed.")
    return
  }

  const cwd = yield* git.checkout(branch)
  const summary = yield* agent.run({ cwd, prompt, model: config.model, maxBudgetUsd: config.runCapUsd })

  if (!(yield* git.commit(`${issue.title} (#${issue.number})`))) {
    yield* Console.log("The agent changed nothing, so there is no pull request.")
    return
  }
  yield* git.push(branch)
  const url = yield* gitHub.openPr({
    branch,
    title: issue.title,
    body: `Closes #${issue.number}\n\n${summary}`,
  })
  yield* Console.log(`Opened ${url}`)
}, Effect.scoped)
