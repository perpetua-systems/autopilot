# Autopilot

Autopilot takes one task, runs a Claude coding agent on [perpetua](https://github.com/perpetua-systems/perpetua), opens a pull request and records the cost in `runs.jsonl`. [DESIGN.md](DESIGN.md) explains how, and [ROADMAP.md](ROADMAP.md) lists what it works on when no issue is labelled `ready`.

It runs on GitHub Actions: [.github/workflows/run.yml](.github/workflows/run.yml). **For now, the run every six hours is only a dry run.** Real runs are started by hand.

## Set up

### 1. Prepare `perpetua`

It needs a `main` branch and three labels:

```bash
for label in ready in-progress failed; do gh label create "$label" --repo perpetua-systems/perpetua; done
```

### 2. Give it access to `perpetua`

`PERPETUA_GH_TOKEN` lets Autopilot push branches, and open issues and pull requests on `perpetua`. GitHub gives every workflow a token automatically, but that one only works on the repository the workflow is in, which is this one. Autopilot uses it to push `runs.jsonl`.

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new). Choose `perpetua-systems` as the resource owner, only the `perpetua` repository, and read and write access to **Contents**, **Issues** and **Pull requests**. Runs fail once it expires. Then store it. The command asks for the value:

```bash
gh secret set PERPETUA_GH_TOKEN --repo perpetua-systems/autopilot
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

A run that ends without a pull request labels its issue `failed`. If the machine dies during a run, the issue stays `in-progress`. In both cases, label it `ready` to try again, or close it to give up on it. Until then, the issues that it blocks wait, and Autopilot plans nothing new.

GitHub includes $12 of Actions use per month. If you pay for more, set `infraMonthlyUsd` in `autopilot.config.json` to that amount, so it counts towards the monthly budget.
