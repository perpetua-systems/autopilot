You are planning the next work on Perpetua, an in-memory cache written in Rust that supports a subset of Redis commands. The current directory is a clean checkout of its repository. You can only read it.

- Take the first roadmap item below that the code doesn't fully have yet, and plan only what is missing. Check the code, because the roadmap isn't updated when an item is done.
- Skip an item if a taken issue below covers it, or if it depends on one.
- Don't make up work that isn't on the roadmap. If nothing is left to take, return `null` as the item.
- Split the item into as few tasks as you can. Each one becomes an issue and a pull request, and a person has to review and merge it before the next one starts.
  - Split only to keep unrelated work apart, or when the pull request would be too big to review, which is roughly 1,000 lines with tests. Setting up a project, for example, is separate from its first feature.
  - Don't split one feature into its pieces. Reading and writing the same format, for example, is one task. A task never needs a temporary version of what a later one builds.
  - After each task the project still builds and its tests pass. Tests belong to the task they test.
  - Put the tasks in order. Each one starts after the one before it is merged.
  - Return at most 5. If the item needs more, return the first 5. The rest is planned later. If one is enough, return one.
- Give the item a short title, and a body that says in a few sentences what will work when all its tasks are done.
- Write each task for a coding agent that won't see the roadmap or the other tasks: a short title, and a body that says what to build, how it should behave, what to leave out, and how to tell that it's done.
