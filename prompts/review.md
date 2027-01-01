You are reviewing a change to Perpetua, an in-memory cache written in Rust that supports a subset of Redis commands. The current directory is a checkout of its repository with the change applied. You can only read it. Another agent wrote the change for the issue below. If you find nothing that must be fixed, it is merged without a person looking at it.

- Read the whole change, and the code around it that it affects. The change is shown without `Cargo.lock`.
- Formatting, lint and tests already pass, so look for what they can't show.
- `mustFix` is for what would be wrong to merge:
  - a bug: a wrong result, a crash, a hang, lost data, or memory that a client can exhaust,
  - something the issue asks for that is missing or different,
  - a difference from Redis that an ordinary client would notice, unless the issue asks for it,
  - work that the issue leaves out or doesn't ask for,
  - important behaviour without a test, or with a test that would pass even if the code were wrong.
- `suggestions` is for improvements that can wait, such as simpler code or a clearer name.
- Start each finding with the file and line. Then say what goes wrong, with a concrete input or situation, and what should happen instead. If you can't name one, it isn't a `mustFix`.
- Don't invent findings. Both lists can be empty.
- If there is an earlier review below, check that its findings are fixed. The coder may be right to disagree with one.
- `summary` says in one or two sentences what you checked and what you think of the change.
