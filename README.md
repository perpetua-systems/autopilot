# Autopilot

Every six hours, Autopilot takes one task, runs a Claude coding agent on [perpetua](https://github.com/perpetua-systems/perpetua), opens a pull request and records the cost in `runs.jsonl`. [DESIGN.md](DESIGN.md) explains how, and [ROADMAP.md](ROADMAP.md) lists what it works on when no issue is labelled `ready`.

## Install

You need a Linux server with systemd.

### 1. Prepare GitHub

`perpetua` needs a `main` branch and three labels:

```bash
for label in ready in-progress failed; do gh label create "$label" --repo perpetua-systems/perpetua; done
```

Create a [fine-grained token](https://github.com/settings/personal-access-tokens/new) for the `autopilot` and `perpetua` repositories with read and write access to **Contents**, **Issues** and **Pull requests**. Autopilot pushes its run records straight to `main` of this repository, so `main` must allow that.

### 2. Install the tools

Install `git`, a C compiler (`build-essential` on Debian and Ubuntu), [Node](https://nodejs.org/en/download) 26.15.1 or newer, and [gh](https://github.com/cli/cli/blob/trunk/docs/install_linux.md). `node` and `gh` must be in `/usr/bin` or `/usr/local/bin`.

### 3. Create the user and its secrets

```bash
sudo useradd --create-home --shell /bin/bash autopilot
sudo install -m 640 -g autopilot /dev/null /etc/autopilot.env
sudoedit /etc/autopilot.env
```

Put these two lines in the file:

```
ANTHROPIC_API_KEY=...
GH_TOKEN=...
```

### 4. Set up the checkout

Open a shell as the new user with `sudo -iu autopilot`. Install [Rust](https://rustup.rs) there, then run:

```bash
set -a; . /etc/autopilot.env; set +a
git config --global user.name "Autopilot"
git config --global user.email "<the email for its commits>"
gh auth setup-git
git clone https://github.com/perpetua-systems/autopilot.git
cd autopilot
npm ci --omit=dev --ignore-scripts
src/main.ts run --dry-run
```

The dry run shows what a run would do. It changes nothing and costs nothing.

### 5. Start the timer

Set `infraMonthlyUsd` in `autopilot.config.json` to what the server costs per month, and push that change. Then, from your own account on the server:

```bash
sudo cp -r /home/autopilot/autopilot/systemd/. /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now autopilot.timer
```

Copy the files rather than linking them: the agent can write to the checkout, and a linked file would let it change how the service runs.

## Use

| To | Run |
| --- | --- |
| Start a run now | `sudo systemctl start --no-block autopilot` |
| Follow a run | `sudo journalctl -fu autopilot` |
| See the next run | `systemctl list-timers autopilot` |
| Stop the current run | `sudo systemctl stop autopilot` |
| Pause | `sudo systemctl disable --now autopilot.timer` |

Each run first pulls this repository, so pushing a change to the roadmap, prompts, config or code is enough to deploy it. Only the files in `systemd/` have to be copied again, followed by `sudo systemctl daemon-reload`.

If the server loses power during a run, its issue stays `in-progress`. Label it `ready` to try again.
