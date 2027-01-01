# Autopilot design (v0)

Autopilot is the harness that runs Perpetua's experiments. On a timer it picks one task, runs a Claude coding agent on the `perpetua` repo, opens a pull request, has it reviewed, merges it and records what the run cost.

Principle: start with the simplest thing that works, then improve it one step at a time.

## Stack

- TypeScript on Node.
- Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) to run the agent. Opus for coding and reviewing, Sonnet for planning.
- Effect (`effect`) for program structure: errors, timeouts, cleanup and services.
- `git` and the `gh` CLI, called as subprocesses.
- No other dependencies unless one is clearly needed.
- Everything stays up to date: use the latest stable release of the Node runtime and of every dependency. Check the current version when adding one, and update regularly.

## How Effect is used

- Each step of the run flow is an Effect; `run` composes them in order.
- Failures are tagged errors, and each one maps to a run `outcome` (for example budget hit → `aborted_budget`). A skipped run is a normal result, not an error.
- The lock file and the work directory are scoped resources, so they are released on success, failure or interruption.
- The 55-minute limit is a timeout on the whole run. It stays under an hour, because that is how long the GitHub token lasts.
- GitHub, Git, the agent and the run log are services, so tests can swap in fakes.
- Config and run records are validated with Schema.
- The Agent SDK's async generator is wrapped once, at the agent service boundary.

Use the basics only. No streams, fibers or custom runtimes until something needs them.

## Where it runs

GitHub Actions. The workflow in `.github/workflows/run.yml` calls `autopilot run` every six hours, each time on a new machine that is deleted afterwards. Only what a run pushes to GitHub is kept. The command takes no arguments and needs no human. For now, scheduled runs are dry runs and real runs are started by hand.

## Run flow

1. **Skip checks.** Exit without doing anything if:
   - the monthly budget would be exceeded (see Budget),
   - another run is still in progress on the same machine (lock file). On GitHub Actions, the workflow's `concurrency` setting makes a second run wait instead,
   - an earlier Autopilot PR is still open on `perpetua`.
2. **Pick the task.** Take the oldest open issue on `perpetua` labelled `ready` that isn't blocked by another open issue. If all of them are blocked, stop.
   If there is none, run a short planning call: Claude reads `ROADMAP.md` and the current `perpetua` code, and splits the next roadmap item into as few tasks as it can, five at most. Autopilot opens an issue for each, blocked by the one before it, and uses the first. If there are several, they are sub-issues of an issue for the whole item, which has no label and is never worked on itself.
3. **Mark it.** Replace `ready` with `in-progress`.
4. **Prepare the code.** Check out a clean `main` of `perpetua` in the work directory and create branch `exp/<issue>-<run-id>`. If the clone is still there from an earlier run, reuse it so the Rust build cache survives.
5. **Run the agent** in that directory.
   - Prompt: `prompts/agent.md` plus the issue title and body (not its comments).
   - Limits: `maxBudgetUsd: 4`, shared with the fixes after a review.
   - Permissions: `permissionMode: "bypassPermissions"`, file and shell tools only, no web tools.
6. **Publish the result.**
   - Files changed: Autopilot commits, pushes and opens a PR with `Closes #<issue>` and the agent's summary. The PR for an item's last open sub-issue closes the item's issue too.
   - No changes, an error, or a limit hit: label the issue `failed` and comment with the reason.
7. **Review it.** In up to five rounds, with the coder fixing what is found in between:
   - Autopilot runs `cargo fmt`, `clippy` and `test` itself. If one fails, its output goes to the coder and the reviewer isn't called yet.
   - The reviewer, a separate agent that can only read, gets the issue and the change, and comments on the PR. It lists what must be fixed and what it only suggests. A change with nothing to fix is approved.
   - Every round leaves one comment with the same layout: verdict, summary, checks, what must be fixed, suggestions. Autopilot's code builds it from the reviewer's answer.
   - The coder fixes the findings, or says why one is wrong, and the next round starts.
   - From its second review on, the reviewer only blocks what is still not fixed, bugs that ordinary use would hit, and limits stricter than Redis's. Otherwise each round would find a new reason not to merge.
8. **Merge it.** No agent does this. Autopilot's own code squash-merges the PR if the checks passed and the reviewer approved that exact commit. Otherwise the PR stays open with the reason, and nothing new starts until a maintainer merges or closes it.
9. **Record the run.** Append one line to `runs.jsonl`, then commit and push it to this repo.

## Labels

| Label | Meaning |
| --- | --- |
| `ready` | Autopilot may pick this issue. Only maintainers can apply labels, so issues from outside users wait for approval. |
| `in-progress` | A run has taken it. |
| `failed` | The last run did not produce a PR. Re-add `ready` to retry. |

## Merging

Autopilot merges what its reviewer approves, so a maintainer only looks at PRs that it leaves open. It never picks one of those up again. Merge it with "Squash and merge", so that the commit on `main` keeps Autopilot as its author, or close it and relabel the issue.

GitHub doesn't let an account approve its own PR, so an approval is a comment.

## Budget

- `monthlyCapUsd: 500` covers Claude and infrastructure.
- `infraMonthlyUsd`: what running Autopilot costs per month besides Claude, set in config.
- `runCapUsd: 4` for coding and fixes, `planCapUsd: 0.5` for the planning call, `reviewCapUsd: 2` for all reviews in a run.
- Claude spend this month is the sum of `cost_usd` in `runs.jsonl` for the current UTC month. Cost per run comes from the SDK's result message.
- A run starts only if `spend + infraMonthlyUsd + runCapUsd + planCapUsd + reviewCapUsd <= monthlyCapUsd`.

## Run record

One JSON object per line in `runs.jsonl`:

```json
{"id":"20261230T060000Z","started_at":"2026-12-30T06:00:00Z","issue":12,"branch":"exp/12-20261230T060000Z","pr":34,"outcome":"pr_opened","cost_usd":2.31,"duration_s":1240,"model":"<model id>","summary":"Added EXPIRE and TTL."}
```

`outcome` is one of `merged`, `pr_opened` (left open for a maintainer), `no_changes`, `failed`, `aborted_budget`, `aborted_timeout`. `pr` is `null` when no PR was opened. `issue` and `branch` are `null` when the planning call ended without an issue. `model` is then the planning model, and otherwise the coding model, even though `cost_usd` covers all agents.

## Config and secrets

- `autopilot.config.json`: target repo (`perpetua-systems/perpetua`), `models` with the model and effort of each agent (`plan`, `code`, `review`), the budget values above.
- Autopilot is a GitHub App, `perpetua-bot`. Everything it does on `perpetua` shows that name.
- Repository variable: `APP_CLIENT_ID`.
- Repository secrets:
  - `ANTHROPIC_API_KEY`: pays for the agent.
  - `APP_PRIVATE_KEY`: each run exchanges it for a token that lasts an hour. Only the token is passed to Autopilot.
- No isolation in v0. The agent runs as the same user and can read these secrets. This is an accepted risk, limited by the `ready` label rule.

## Agent instructions (`prompts/agent.md`)

Keep them short:

- What Perpetua is: an in-memory cache in Rust that supports a subset of Redis commands.
- Work only on the given issue.
- Add tests. Run `cargo fmt`, `cargo clippy`, `cargo build` and `cargo test` before finishing.
- Do not commit, push or change git remotes.
- End with a short summary of what changed.