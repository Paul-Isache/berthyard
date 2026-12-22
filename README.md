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

> **Status: early scaffold.** The CLI and its commands are in place, but none of them do anything yet. The [product plan](docs/plan.md) describes what is being built and in what order.

## The idea

```console
$ berth init                          # scan the repo once, write berth.yaml
$ berth up fix-login --agent claude   # branch + container + services + agent
$ berth up add-billing --agent codex  # another one, fully isolated
$ berth ls                            # what every agent is doing
$ berth review fix-login              # diff, tests, preview URL
$ berth merge fix-login
```

- **`init` writes the environment for you.** It reads your manifests, lockfiles, CI workflows and Docker files and works out your runtime, package manager, commands, services and ports. It writes them to a `berth.yaml` you review and commit. Nobody hand-writes a Dockerfile.
- **One task = one branch = one environment.** Every agent gets its own container, its own clone, its own database and ports. Only the package cache is shared.
- **Any agent.** Claude Code first, then Codex, OpenCode and Gemini CLI through adapters.
- **Review is the bottleneck.** `review` and `merge` show what each agent did, whether its tests pass, and the app running on its branch.

See [docs/plan.md](docs/plan.md) for the scanner design, generated files, architecture, roadmap and how Berthyard compares with Docker Sandboxes, Container Use and similar tools.

## Commands

| Command                 | What it will do                                                         | Phase |
| ----------------------- | ----------------------------------------------------------------------- | ----- |
| `berth init`            | Scan the repo, write `berth.yaml`, generate artifacts, run verification | 1     |
| `berth up <branch>`     | Create the branch, start the environment, launch the agent              | 1     |
| `berth ls`              | List tasks with status, branch, ports, RAM and last activity            | 1     |
| `berth attach <branch>` | Open the agent's terminal session                                       | 1     |
| `berth diff <branch>`   | Show the diff against the base branch                                   | 1     |
| `berth down <branch>`   | Remove the container, services and volumes                              | 1     |
| `berth doctor`          | Check Docker, free RAM, manifest health and stale images                | 2     |
| `berth logs <branch>`   | Show agent and service logs                                             | 2     |
| `berth open <branch>`   | Open that branch's preview URL                                          | 2     |
| `berth gc`              | Remove orphaned containers, old images and dead volumes                 | 2     |
| `berth review <branch>` | Diff, test result, agent summary and preview in one view                | 3     |
| `berth merge <branch>`  | Merge locally, or push and open a PR                                    | 3     |

Until a command ships, it exits with code 3 and says which phase it is planned for.

## Development

Requires Node.js 22 or later.

```console
$ npm install
$ npm run check      # lint, typecheck, build and run all tests
$ node dist/src/bin.js --help
```

| Script           | What it does                                                    |
| ---------------- | --------------------------------------------------------------- |
| `npm run build`  | Compile TypeScript to `dist/`                                   |
| `npm test`       | Build, then run the test suite with Node's built-in test runner |
| `npm run lint`   | Check formatting and lint rules with Biome                      |
| `npm run format` | Fix formatting                                                  |

See [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.

## License

Berthyard is licensed under the [GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).

You can use, modify and share it freely. If you change Berthyard and let others use your modified version, including over a network as a hosted service, you must make your changes available under the same license.

The Berthyard name and logo are not covered by the code license.

Copyright © 2026 Paul Isache.
