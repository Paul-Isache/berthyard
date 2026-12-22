<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/lockup-dark.svg">
    <img src="assets/logo/lockup-light.svg" alt="Berthyard" width="420">
  </picture>
</p>

<p align="center">
  Run AI coding agents in parallel. Each one gets its own branch and its own isolated environment, generated from your repo.
</p>

<p align="center">
  <a href="https://github.com/Paul-Isache/berthyard/actions/workflows/ci.yml"><img src="https://github.com/Paul-Isache/berthyard/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue" alt="License: AGPL-3.0"></a>
</p>

> **Status: Phase 1.** `init`, `up`, `ls`, `attach`, `logs`, `diff` and `down` work, with Docker, for Node and Python projects. Services (databases and the like), review, merge and remote backends come in later phases: see the [product plan](docs/plan.md).

## Quick start

You need Docker and Node.js 22 or later.

```console
$ npm install --global github:Paul-Isache/berthyard
$ cd your-repo
$ berth init                                   # scan, write berth.yaml, build the image, run install + tests once
$ export CLAUDE_CODE_OAUTH_TOKEN=...           # or ANTHROPIC_API_KEY; `claude setup-token` prints one
$ berth up fix-login -p "Fix the login redirect loop"
$ berth up add-billing --agent codex           # another task, fully isolated
$ berth ls                                     # what every agent is doing
$ berth attach fix-login                       # watch or talk to it; Ctrl-b d to detach
$ berth diff fix-login                         # copy its commits to agent/fix-login and show them
$ berth down fix-login                         # keep the branch, remove the container
```

What happens on `berth up fix-login`:

1. The image for this repo is built once, from `berth.yaml` and your lockfiles, and reused until they change.
2. A container starts with your repository's `.git` mounted **read-only**. It clones it, checks out a new branch `agent/fix-login` from your current commit, and runs the install command.
3. The agent starts inside `tmux` with your prompt, in a mode that skips permission prompts: the container is the boundary.
4. Its commits come back only when you ask (`diff` or `down`), through a git bundle the host fetches. Nothing in the container can write to your repository.

## Why

- **`init` writes the environment for you.** It reads your manifests, lockfiles, CI workflows and Docker files and works out your runtime, package manager, commands, services and ports. It writes them to a `berth.yaml` you review and commit. Nobody hand-writes a Dockerfile.
- **One task = one branch = one environment.** Every agent gets its own container, its own clone, its own database and ports. Only the package cache is shared.
- **Any agent.** Claude Code first, then Codex, OpenCode and Gemini CLI through adapters.
- **Review is the bottleneck.** `review` and `merge` show what each agent did, whether its tests pass, and the app running on its branch.

See [docs/plan.md](docs/plan.md) for the scanner design, generated files, architecture, roadmap and how Berthyard compares with Docker Sandboxes, Container Use and similar tools.

## Commands

| Command               | What it does                                                                                    | Status  |
| --------------------- | ----------------------------------------------------------------------------------------------- | ------- |
| `berth init`          | Scan the repo, write `berth.yaml` and `berth.lock`, build the image, run install and tests once | works   |
| `berth up <task>`     | Create `agent/<task>`, start its container and launch the agent                                 | works   |
| `berth ls`            | List tasks with their state, branch, commits and ports                                          | works   |
| `berth attach <task>` | Open the agent's terminal                                                                       | works   |
| `berth logs <task>`   | Show setup output, or the install log with `--install`                                          | works   |
| `berth diff <task>`   | Copy the task's commits to `agent/<task>` and show the diff                                     | works   |
| `berth down <task>`   | Copy the commits, then remove the container; refuses while work is uncommitted                  | works   |
| `berth doctor`        | Check Docker, free RAM, manifest health and stale images                                        | phase 2 |
| `berth open <task>`   | Open that task's preview URL                                                                    | phase 2 |
| `berth gc`            | Remove orphaned containers, old images and dead volumes                                         | phase 2 |
| `berth review <task>` | Diff, test result, agent summary and preview in one view                                        | phase 3 |
| `berth merge <task>`  | Merge locally, or push and open a PR                                                            | phase 3 |

`berth <command> --help` lists each command's options. A command that has not shipped yet exits with code 3 and says which phase it is planned for.

## What `berth init` detects

|                 | Signals, strongest first                                                            |
| --------------- | ----------------------------------------------------------------------------------- |
| Node version    | `.nvmrc`, `.node-version`, `.tool-versions`, CI `setup-node`, `engines`             |
| Package manager | `packageManager`, lockfiles, CI setup actions (npm, pnpm, yarn, bun)                |
| Python          | `.python-version`, CI `setup-python`, `requires-python`; uv, poetry or pip          |
| Commands        | CI workflow steps, confirmed by `package.json` scripts or Python tools              |
| Monorepos       | pnpm, npm and yarn workspaces                                                       |
| Services        | CI `services:` and compose files (recorded now, started from phase 2)               |
| Env vars        | Names from `.env.example`; values are never read, and `.env` files are never opened |

Every value records its source and a confidence. Anything berth is unsure of is listed under `unresolved` in `berth.yaml`. If the project lives in a subfolder, berth finds it, or you choose one with `--workdir`.

Behind a proxy that inspects TLS, set `BERTH_CA_CERT` (or `NODE_EXTRA_CA_CERTS`) to your CA file and berth adds it to the image.

## Development

Requires Node.js 22 or later.

```console
$ npm install
$ npm run check      # lint, typecheck, build and run all tests
$ node dist/src/bin.js --help
```

| Script                            | What it does                                                          |
| --------------------------------- | --------------------------------------------------------------------- |
| `npm run build`                   | Compile TypeScript to `dist/`                                         |
| `npm test`                        | Build, then run the unit tests with Node's built-in test runner       |
| `BERTH_DOCKER_TESTS=1 npm test`   | Also run the end-to-end tests against a real Docker daemon            |
| `BERTH_REAL_REPOS=/a,/b npm test` | Also check that `init` reads those repositories into a valid manifest |
| `npm run lint`                    | Check formatting and lint rules with Biome                            |
| `npm run format`                  | Fix formatting                                                        |

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

Berthyard is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

You can use, modify and share it freely. If you change Berthyard and let others use your modified version, including over a network as a hosted service, you must make your changes available under the same license.

The Berthyard name and logo are not covered by the code license.

Copyright © 2026 Paul Isache.
