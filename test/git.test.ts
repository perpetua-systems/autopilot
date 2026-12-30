import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { Effect } from "effect"
import { Git, gitLive } from "../src/git.ts"

test("the live Git service, against a local remote", async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "autopilot-"))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  for (const who of ["AUTHOR", "COMMITTER"]) {
    process.env[`GIT_${who}_NAME`] = "Test"
    process.env[`GIT_${who}_EMAIL`] = "test@example.test"
  }
  const git = (cwd: string, ...args: Array<string>) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()

  const remote = join(tmp, "remote.git")
  const seed = join(tmp, "seed")
  git(tmp, "init", "--bare", "--initial-branch=main", remote)
  git(tmp, "clone", remote, seed)
  git(seed, "checkout", "-B", "main")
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

  await t.test("publishes edits and the agent's own commits as one commit", async () => {
    await scoped((service, cwd) =>
      Effect.gen(function* () {
        writeFileSync(join(cwd, "lib.rs"), "v2\n")
        git(cwd, "commit", "-am", "the agent was told not to")
        writeFileSync(join(cwd, "new.rs"), "new\n")
        mkdirSync(join(cwd, "target"))
        writeFileSync(join(cwd, "target", "cache"), "slow to build\n")
        assert.equal(yield* service.commit("Add new (#1)"), true)
        yield* service.push("exp/1-a")
      }), "exp/1-a")
    assert.equal(git(remote, "log", "--format=%s", "main..exp/1-a"), "Add new (#1)")
    assert.equal(git(remote, "diff", "--name-only", "main", "exp/1-a"), "lib.rs\nnew.rs")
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
