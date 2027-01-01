import { existsSync } from "node:fs"
import { join } from "node:path"
import { Context, Effect, Layer, type Scope } from "effect"
import { type CommandError, exec } from "./exec.ts"

export class Git extends Context.Service<Git, {
  /**
   * Puts a clean, up-to-date `main` on a new branch and returns the directory.
   * The clone is reset, but kept, when the scope closes.
   */
  readonly checkout: (branch: string) => Effect.Effect<string, CommandError, Scope.Scope>
  /** Commits everything that differs from `since`, which is `origin/main` unless given. Returns false if nothing does. */
  readonly commit: (message: string, since?: string) => Effect.Effect<boolean, CommandError>
  /** Returns the id of the pushed commit. */
  readonly push: (branch: string) => Effect.Effect<string, CommandError>
  /** What the commits on this branch change, without the lock file. */
  readonly diff: Effect.Effect<string, CommandError>
}>()("autopilot/Git") {}

// Authenticate through `gh` without touching the machine's git config.
const auth = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"]

export const gitIn = (dir?: string) => (...args: ReadonlyArray<string>) => exec("git", [...auth, ...args], dir)

export const gitLive = ({ remote, dir }: { remote: string; dir: string }) => {
  const git = gitIn(dir)

  // No `-x`: ignored files stay, so the Rust build cache in target/ survives.
  const clean = git("clean", "-ffd")

  const reset = (branch: string) =>
    Effect.gen(function* () {
      yield* git("checkout", "--force", "--detach", "origin/main")
      yield* clean
      yield* git("branch", "-D", branch)
    })

  return Layer.succeed(Git, {
    checkout: Effect.fn("Git.checkout")(function* (branch) {
      yield* Effect.addFinalizer(() => Effect.ignore(reset(branch)))
      if (!existsSync(join(dir, ".git"))) yield* gitIn()("clone", remote, dir)
      yield* git("fetch", "origin", "main")
      yield* git("checkout", "--force", "--no-track", "-B", branch, "origin/main")
      yield* clean
      return dir
    }),
    commit: Effect.fn("Git.commit")(function* (message, since = "origin/main") {
      // Fold in any commits the agent made despite its instructions.
      const base = yield* git("merge-base", "HEAD", since)
      yield* git("reset", "--soft", base)
      yield* git("add", "--all")
      if ((yield* git("diff", "--cached", "--name-only")) === "") return false
      yield* git("commit", "--message", message)
      return true
    }),
    push: (branch) => Effect.andThen(git("push", "origin", `HEAD:refs/heads/${branch}`), git("rev-parse", "HEAD")),
    diff: git("diff", "origin/main...HEAD", "--", ".", ":(exclude)Cargo.lock"),
  })
}
