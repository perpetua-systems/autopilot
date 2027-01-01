import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test, type TestContext } from "node:test"
import { Effect } from "effect"
import { Git, gitLive } from "../src/git.ts"
import { RunLog, runLogLive, type RunRecord } from "../src/runlog.ts"

const git = (cwd: string, ...args: Array<string>) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

/** An empty bare repository, and a clone of it. */
const emptyRemote = (t: TestContext) => {
  const tmp = mkdtempSync(join(tmpdir(), "autopilot-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] = "Test"
    process.env[`GIT_${who}_EMAIL`] = "test@example.test"
  }
  const remote = join(tmp, "remote.git")
  const seed = join(tmp, "seed")
  git(tmp, "init", "--bare", "--initial-branch=main", remote)
  git(tmp, "clone", remote, seed)
  git(seed, "checkout", "-B", "main")
  return { tmp, remote, seed }
}

test("the live Git service, against a local remote", async (t) => {
  const { tmp, remote, seed } = emptyRemote(t)
  writeFileSync(join(seed, ".gitignore"), "/target\n")
  writeFileSync(join(seed, "lib.rs"), "v1\n")
  git(seed, "add", "--all")
  git(seed, "commit", "-m", "seed")
  git(seed, "push", "origin", "main")

  const dir = join(tmp, "work", "perpetua")
  const scoped = <A, E>(use: (git: typeof Git.Service, cwd: string) => Effect.Effect<A, E>, branch: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const service = yield* Git
        return yield* use(service, yield* service.checkout(branch))
      }).pipe(Effect.scoped, Effect.provide(gitLive({ remote, dir }))),
    )

  await t.test("publishes edits and the agent's own commits as one commit, and a fix as another", async () => {
    await scoped((service, cwd) =>
      Effect.gen(function* () {
        writeFileSync(join(cwd, "lib.rs"), "v2\n")
        git(cwd, "commit", "-am", "the agent was told not to")
        writeFileSync(join(cwd, "new.rs"), "new\n")
        mkdirSync(join(cwd, "target"))
        writeFileSync(join(cwd, "target", "cache"), "slow to build\n")
        writeFileSync(join(cwd, "Cargo.lock"), "generated\n")
        assert.equal(yield* service.commit("Add new (#1)"), true)
        assert.equal(yield* service.push("exp/1-a"), git(remote, "rev-parse", "exp/1-a"))

        // A fix goes on top, so that it can be pushed and an empty one is noticed.
        assert.equal(yield* service.commit("Fix", "origin/exp/1-a"), false)
        writeFileSync(join(cwd, "new.rs"), "fixed\n")
        git(cwd, "commit", "-am", "the agent was told not to")
        assert.equal(yield* service.commit("Fix", "origin/exp/1-a"), true)
        assert.equal(yield* service.push("exp/1-a"), git(remote, "rev-parse", "exp/1-a"))
        const diff = yield* service.diff
        assert.ok(diff.includes("+v2") && diff.includes("+fixed") && !diff.includes("generated"))
      }), "exp/1-a")
    assert.equal(git(remote, "log", "--format=%s", "main..exp/1-a"), "Fix\nAdd new (#1)")
    assert.equal(git(remote, "diff", "--name-only", "main", "exp/1-a"), "Cargo.lock\nlib.rs\nnew.rs")
  })

  await t.test("resets the clone when the scope closes, but keeps the build cache", () => {
    assert.equal(git(dir, "status", "--porcelain"), "")
    assert.equal(git(dir, "branch", "--list", "exp/*"), "")
    assert.equal(readFileSync(join(dir, "lib.rs"), "utf8"), "v1\n")
    assert.ok(existsSync(join(dir, "target", "cache")))
  })

  await t.test("starts from the latest main, without leftovers of a crashed run", async () => {
    writeFileSync(join(dir, "lib.rs"), "half-done\n")
    writeFileSync(join(dir, "junk.rs"), "junk\n")
    writeFileSync(join(seed, "lib.rs"), "v3\n")
    git(seed, "commit", "-am", "newer main")
    git(seed, "push", "origin", "main")
    const changed = await scoped((service, cwd) => {
      assert.equal(readFileSync(join(cwd, "lib.rs"), "utf8"), "v3\n")
      assert.ok(!existsSync(join(cwd, "junk.rs")))
      assert.ok(existsSync(join(cwd, "target", "cache")))
      return service.commit("nothing to commit")
    }, "exp/2-b")
    assert.equal(changed, false)
  })
})

test("the live run log, against a local remote", async (t) => {
  const { tmp, remote, seed: dir } = emptyRemote(t)
  writeFileSync(join(dir, "code.ts"), "v1\n")
  git(dir, "add", "--all")
  git(dir, "commit", "-m", "seed")

  const record: RunRecord = {
    id: "20261230T060000Z",
    started_at: "2026-12-30T06:00:00Z",
    issue: 12,
    branch: "exp/12-20261230T060000Z",
    pr: 34,
    outcome: "pr_opened",
    cost_usd: 2.31,
    duration_s: 1240,
    model: "some-model",
    summary: "Added EXPIRE.\nAdded TTL.",
  }
  const append = (id: string) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* (yield* RunLog).append({ ...record, id })
      }).pipe(Effect.provide(runLogLive(dir))),
    )
  const records = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return yield* (yield* RunLog).records
      }).pipe(Effect.provide(runLogLive(dir))),
    )
  const pushed = () => git(remote, "show", "main:runs.jsonl").split("\n").map((line) => JSON.parse(line) as RunRecord)

  await t.test("pushes one line of JSON, even to an empty remote", async () => {
    assert.deepEqual(await records(), [])
    await append("a")
    assert.deepEqual(pushed(), [{ ...record, id: "a" }])
    assert.deepEqual(await records(), pushed())
  })

  await t.test("commits nothing else from the checkout", async () => {
    writeFileSync(join(dir, "code.ts"), "edited\n")
    writeFileSync(join(dir, "staged.ts"), "staged\n")
    git(dir, "add", "staged.ts")
    await append("b")
    assert.deepEqual(pushed().map(({ id }) => id), ["a", "b"])
    assert.equal(git(remote, "diff", "--name-only", "main~1", "main"), "runs.jsonl")
    assert.equal(readFileSync(join(dir, "code.ts"), "utf8"), "edited\n")
  })

  await t.test("catches up first when the remote has moved on", async () => {
    const other = join(tmp, "other")
    git(tmp, "clone", remote, other)
    git(other, "commit", "--allow-empty", "-m", "someone else's work")
    git(other, "push", "origin", "main")
    await append("c")
    assert.deepEqual(pushed().map(({ id }) => id), ["a", "b", "c"])
    assert.equal(git(remote, "log", "-2", "--format=%s", "main"), "chore: record run c\nsomeone else's work")
    assert.equal(readFileSync(join(dir, "code.ts"), "utf8"), "edited\n")
  })

  await t.test("keeps the record when the push fails, and pushes it next time", async () => {
    git(dir, "remote", "set-url", "origin", join(tmp, "missing.git"))
    await assert.rejects(append("d"))
    git(dir, "remote", "set-url", "origin", remote)
    await append("e")
    assert.deepEqual(pushed().map(({ id }) => id), ["a", "b", "c", "d", "e"])
  })

  await t.test("refuses to read a log with a broken line", async () => {
    for (const line of ["<<<<<<< HEAD", "{}", JSON.stringify({ ...record, cost_usd: "2.31" })]) {
      appendFileSync(join(dir, "runs.jsonl"), `${line}\n`)
      await assert.rejects(records(), /Can't read runs\.jsonl/)
      git(dir, "checkout", "--", "runs.jsonl")
    }
  })
})
