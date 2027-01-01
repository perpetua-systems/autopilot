import assert from "node:assert/strict"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { test } from "node:test"
import { Effect } from "effect"
import { GitHub, gitHubLive } from "../src/github.ts"

/** Runs an effect against a `gh` that logs its arguments and fails when one of them is `failsOn`. */
const withGh = async (failsOn: string, use: (gitHub: GitHub["Service"]) => Effect.Effect<unknown, { message: string }>) => {
  const dir = await mkdtemp(join(tmpdir(), "autopilot-gh-"))
  const path = process.env.PATH
  try {
    await writeFile(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${dir}/log"
for arg; do [ "$arg" = "${failsOn}" ] && { echo "'$arg' not found" >&2; exit 1; }; done
[ "$2" = create ] && echo "https://github.com/o/r/issues/40"
case "$*" in
  "issue view 41 "*"--json parent "*) echo 7;;
  "issue view 42 "*"--json parent "*) echo 8;;
  "issue view 7 "*"--json subIssues "*) echo 41;;
  "issue view 8 "*"--json subIssues "*) echo 42,43;;
esac
exit 0
`)
    await chmod(join(dir, "gh"), 0o755)
    process.env.PATH = `${dir}${delimiter}${path}`
    const error = await Effect.runPromise(GitHub.pipe(
      Effect.flatMap(use),
      Effect.match({ onSuccess: () => "", onFailure: (error) => error.message }),
      Effect.provide(gitHubLive("o/r")),
    ))
    return { error, log: (await readFile(join(dir, "log"), "utf8")).trim().split("\n") }
  } finally {
    process.env.PATH = path
    await rm(dir, { recursive: true })
  }
}

test("adds the new label, then removes the other two", async () => {
  const { error, log } = await withGh("", (gitHub) => gitHub.setLabel(12, "in-progress"))
  assert.equal(error, "")
  assert.deepEqual(log, [
    "issue edit 12 --repo o/r --add-label in-progress",
    "issue edit 12 --repo o/r --remove-label ready,failed",
  ])
})

test("removes no label when the new one can't be added", async () => {
  const { error, log } = await withGh("in-progress", (gitHub) => gitHub.setLabel(12, "in-progress"))
  assert.equal(error, "gh failed: 'in-progress' not found")
  assert.equal(log.length, 1)
})

test("opens an issue as ready, and reads its number", async () => {
  let opened: unknown
  const { log } = await withGh("", (gitHub) =>
    Effect.tap(gitHub.openIssue({ title: "Add PING", body: "Reply PONG.", ready: true, parent: 7, blockedBy: 8 }), (issue) => Effect.sync(() => (opened = issue))))
  assert.deepEqual(opened, { number: 40, title: "Add PING", body: "Reply PONG." })
  assert.deepEqual(log, ["issue create --repo o/r --title Add PING --body Reply PONG. --label ready --parent 7 --blocked-by 8"])
})

test("merges only the commit that was reviewed", async () => {
  const { log } = await withGh("", (gitHub) => gitHub.mergePr(34, "abc123"))
  assert.deepEqual(log, ["pr merge 34 --repo o/r --squash --match-head-commit abc123"])
})

test("closes a parent only with its last open sub-issue", async () => {
  let parents: unknown
  const { error } = await withGh("", (gitHub) =>
    Effect.tap(Effect.forEach([41, 42, 12], gitHub.parentToClose), (found) => Effect.sync(() => (parents = found))))
  assert.equal(error, "")
  assert.deepEqual(parents, [7, undefined, undefined])
})

test("an error gives the reason and not the text that was being posted", async () => {
  const { error } = await withGh("the summary", (gitHub) => gitHub.openPr({ branch: "b", title: "t", body: "the summary" }))
  assert.equal(error, "gh failed: 'the summary' not found")
})
