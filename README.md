# Autopilot

Autopilot takes one task, runs a Claude coding agent on [perpetua](https://github.com/perpetua-systems/perpetua), opens a pull request and has a second agent review it. Approved changes are merged without a person looking at them. Each run's cost goes to `runs.jsonl`. [DESIGN.md](DESIGN.md) explains how, and [ROADMAP.md](ROADMAP.md) lists what it works on when no issue is labelled `ready`.

It runs on GitHub Actions: [.github/workflows/run.yml](.github/workflows/run.yml). **For now, the run every six hours is only a dry run.** Real runs are started by hand.

## Set up

### 1. Prepare `perpetua`

It needs a `main` branch and three labels:

```bash
for label in ready in-progress failed; do gh label create "$label" --repo perpetua-systems/perpetua; done
```

### 2. Give it its own GitHub identity

Autopilot is a GitHub App, so its commits, issues and pull requests on `perpetua` show `perpetua-bot` instead of you. GitHub's built-in workflow token can't do this, because it only works on this repository.

You need to be an owner of `perpetua-systems`.

1. Open [this form](https://github.com/organizations/perpetua-systems/settings/apps/new?url=https://github.com/perpetua-systems/autopilot&public=false&webhook_active=false&name=perpetua-bot&contents=write&issues=write&pull_requests=write). It is already filled in, with write access to Contents, Issues and Pull requests. Create the app.
2. On the app's page, note the **Client ID**, and generate a **private key**. Your browser downloads it as a `.pem` file.
3. Under **Install App**, install it on `perpetua-systems`, for the `perpetua` repository only.
4. Store both values, then delete the `.pem` file:

```bash
gh variable set APP_CLIENT_ID --repo perpetua-systems/autopilot
```

```bash
gh secret set APP_PRIVATE_KEY --repo perpetua-systems/autopilot < path/to/key.pem
```

Autopilot pushes its run records straight to `main` of this repository, so `main` must allow that.

### 3. Give it access to Claude

Create an [Anthropic API key](https://platform.claude.com/settings/keys). It pays for the agent. Then store it. The command asks for the value:

```bash
gh secret set ANTHROPIC_API_KEY --repo perpetua-systems/autopilot
```

### 4. Try it

A dry run changes nothing and never calls Claude, so it checks the access to `perpetua` but not to Claude. Start one, then open it on the **Actions** tab:

```bash
gh workflow run run.yml --repo perpetua-systems/autopilot -f dry-run=true
```

## Use

Run these in this folder, or use the **Actions** tab.

| To | Run |
| --- | --- |
| Start a real run | `gh workflow run run.yml` |
| Start a dry run | `gh workflow run run.yml -f dry-run=true` |
| See the runs | `gh run list --workflow run.yml` |
| Follow a run | `gh run watch` |
| Stop a run | `gh run cancel <run id>` |
| Pause the schedule | `gh workflow disable run.yml` |
| Resume the schedule | `gh workflow enable run.yml` |

Each run uses the latest `main`, so pushing a change to the roadmap, prompts, config or code is enough to deploy it.

If the reviewer still finds problems after two fixes, or a run stops halfway, the pull request stays open with the reason. Merge or close it. Autopilot starts nothing new until then.

A run that ends without a pull request labels its issue `failed`. If the machine dies during a run, the issue stays `in-progress`. In both cases, label it `ready` to try again, or close it to give up on it. Until then, the issues that it blocks wait, and Autopilot plans nothing new.

GitHub includes $12 of Actions use per month. If you pay for more, set `infraMonthlyUsd` in `autopilot.config.json` to that amount, so it counts towards the monthly budget.
