# Berthyard: product plan

_Paul Isache · plan as of December 2026_

## Summary

An open-source CLI that runs several AI coding agents in parallel, one branch and one isolated environment per task. Its `init` command scans any repository and generates that environment, so nobody hand-writes a Dockerfile.

**Pitch:** point it at any repo and get one ready-to-run environment per agent, per branch.

**Who it's for:** senior engineers and small teams already using Claude Code or similar agents, who want 3–10 running at once on real applications. Second audience: consulting clients who want the same setup on their own infrastructure.

**Name:** Berthyard, a yard of berths with one agent docked in each. The npm package is `berthyard` (unclaimed on 22 Dec 2026) and the CLI command stays `berth`. `berth`, `branchyard` and `stall` are already taken on npm, and "Berth" is already used by other agent projects on GitHub. Trademarks not yet checked. Logo files are in [`assets/logo`](../assets/logo).

| Tool                                  | What it does well                           | What berth adds                                                             |
| ------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------- |
| Docker Sandboxes (`sbx`)              | microVM per agent, private Docker daemon    | Generated environment, per-branch services, review. `sbx` can be a backend. |
| Dagger Container Use                  | Container and git branch per agent, via MCP | Auto-detection, full app stack, agent-agnostic CLI                          |
| `md`                                  | Branch-locked containers with a full clone  | Detection, services, review and merge                                       |
| Parallel Code                         | Worktree per agent, diff review             | Real isolation of database, ports and dependencies                          |
| Qovery, Bunnyshell, Coder, Codespaces | Full per-branch environments in the cloud   | Local first, agent-aware, no platform to adopt                              |

Sandboxing the agent's shell is solved. The open gaps are generating the environment, running the whole stack per branch, and reviewing many agents' output.

## How it works

The developer runs `init` once per repo and reviews the manifest it writes. After that, each task gets its own branch, container and services, and comes back as a branch to review.

```mermaid
flowchart TD
  subgraph init["Once per repo: berth init"]
    A[Scan the repo<br/>manifests, lockfiles, CI, Docker files, .env.example] --> B[Fill gaps, optional<br/>LLM pass on low-confidence fields]
    B --> C[Write berth.yaml<br/>single source of truth]
    C --> D[You review<br/>answer open questions, commit]
    D --> E[Generate files<br/>Dockerfile, compose, agent config, berth.lock]
    E --> F[Verify in a container<br/>build, install, test; fix and retry]
  end
  subgraph task["Per task: berth up fix-login --agent claude"]
    G[Start the task<br/>branch, container, services, clone, ports, seeded DB] --> H[Run the agent<br/>prompt, discovered commands, scoped secrets]
    H --> I[Monitor<br/>berth ls or the TUI]
    I --> J[Sync back<br/>git bundle into agent/fix-login]
    J --> K[Review<br/>diff, tests, summary, preview URL]
    K --> L[Merge or discard<br/>merge or PR; berth down cleans up]
  end
  F -- then, for each task --> G
```

Init runs again only when dependencies change. The task loop runs for every agent, several at once.

## The init scanner

Detection runs in two layers: deterministic rules first, an optional LLM pass second, and every result lands in a manifest people review. It must be boring and predictable, because a wrong environment that looks right is worse than none.

### Layer 1: deterministic signals

| What to find                    | Signals, in priority order                                                                                                                                                                   |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime and version             | `.tool-versions`, `.nvmrc`, `package.json` `engines`, `.python-version`, `pyproject.toml` `requires-python`, `go.mod`, `rust-toolchain.toml`, `Gemfile`, `composer.json`, `pom.xml` / Gradle |
| Package manager                 | Lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `bun.lock`, `uv.lock`, `poetry.lock`, `requirements*.txt`), then the `packageManager` field                                    |
| Build, test, lint, dev commands | CI workflows first, then `Makefile` / `justfile`, package scripts, `Procfile`                                                                                                                |
| Services                        | `docker-compose*.yml`, `services:` in CI, known client libraries (`pg`, `ioredis`, `psycopg`)                                                                                                |
| Env vars                        | `.env.example`, compose `environment`, CI `env`                                                                                                                                              |
| Ports                           | Compose, Dockerfile `EXPOSE`, `devcontainer.json` `forwardPorts`, dev scripts                                                                                                                |
| OS packages                     | Existing Dockerfile, `devcontainer.json`, CI `apt-get` steps, known native modules (Playwright, sharp, canvas)                                                                               |

CI workflows are the strongest signal: they are the commands that pass on a clean machine. An existing `devcontainer.json` or Dockerfile comes second and is reused as the base where possible. The scanner reads `.env.example` only, never `.env` or other secret files, and executes nothing.

### Layer 2: optional LLM pass

- Runs only on fields that are missing or low confidence.
- Input is a few excerpts: README setup section, CI files, scripts. The tool shows which files it would send before sending.
- Output is structured values plus a one-line reason for each.
- Opt-in. Repo content is treated as data, so an instruction in a README changes nothing.

### Confidence and provenance

Each field carries `confidence` (high, medium, low) and `source` (file and line). Two agreeing signals give high, one gives medium, and an LLM-only value stays low until verification proves it. People edit `berth.yaml`, never the generated files, and fields marked `locked: true` survive a rescan.

### Verification loop

1. Build the image.
2. Run the install command.
3. Start services and run migrations.
4. Run the test command.
5. On failure, classify the error (missing OS package, wrong runtime, missing env var, unreachable service), fix the manifest and retry, up to about three times.

The report separates "the environment is broken" from "the environment works and some tests fail", since many repos have failing tests on main.

### Monorepos

- Detect workspaces from `pnpm-workspace.yaml`, `workspaces`, `turbo.json`, `nx.json`, `go.work`, Cargo and uv workspaces.
- One manifest with a `targets` list, each with its own commands, services and ports.
- One image for the whole repo by default, since workspaces share a lockfile. Split only for mixed-language repos.
- `berth up <branch> --target api` starts only what that target needs.

### When detection is unsure

- Interactive mode asks a short question with the candidates found.
- Non-interactive mode writes the best guess as `confidence: low` and lists it under `unresolved`.
- `berth doctor` won't report healthy while `unresolved` has entries.
- If nothing is detected, fall back to a base image with git and the agent CLI. The agent still works, just slower to start.

## Generated artifacts

`init` writes five things, all under `.berth/`. Only `berth.yaml` and `berth.lock` are committed. The examples are for a Fastify API with Postgres and Redis.

### Manifest: `berth.yaml`

```yaml
version: 1
project: orders-api
runtime:
  node: { version: "22.11", source: .nvmrc, confidence: high }
packageManager: { name: pnpm, version: "9.12", source: package.json }
osPackages: [git, curl, ca-certificates, ripgrep, postgresql-client]
commands:
  install: pnpm install --frozen-lockfile
  build: pnpm build
  test: { run: pnpm test, source: .github/workflows/ci.yml, confidence: high }
  dev: pnpm dev
  migrate: pnpm db:migrate
  seed: { run: pnpm db:seed, confidence: medium }
services:
  postgres: { image: "postgres:16", env: DATABASE_URL, db: orders }
  redis: { image: "redis:7", env: REDIS_URL }
ports:
  - { name: http, container: 3000, preview: true }
env:
  required: [DATABASE_URL, REDIS_URL, JWT_SECRET]
  generate: { JWT_SECRET: random }
  fromHost: [NPM_TOKEN]
agents:
  default: claude
resources: { cpus: 2, memory: 4g }
network:
  allow: [registry.npmjs.org, api.anthropic.com, github.com]
unresolved: []
```

### Dockerfile

Debian slim, not Alpine: musl breaks native Node modules and Playwright browsers. Layers run from least to most often changed, so most rebuilds hit the cache.

```dockerfile
FROM debian:bookworm-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends \
    git curl ca-certificates ripgrep postgresql-client    # 1. OS deps
COPY --from=node:22.11-bookworm-slim /usr/local /usr/local # 2. runtime
RUN corepack enable && npm i -g @anthropic-ai/claude-code  # 3. agent CLIs
WORKDIR /seed
COPY package.json pnpm-lock.yaml ./                        # 4. lockfile install
RUN --mount=type=cache,target=/pnpm-store \
    pnpm install --frozen-lockfile --store-dir /pnpm-store
```

The repo isn't copied into the image. It's cloned at `up` time, and the prebuilt `node_modules` is copied into the clone, so each agent has its own.

### Compose file

One compose project per task, so each gets its own network and service names never collide.

```yaml
name: berth-orders-api-fix-login
services:
  agent:
    image: berth/orders-api:3f9a1c
    environment:
      DATABASE_URL: postgres://app:app@postgres:5432/orders
      REDIS_URL: redis://redis:6379
    ports: ["127.0.0.1:41003:3000"]
    mem_limit: 4g
  postgres: { image: "postgres:16", tmpfs: [/var/lib/postgresql/data] }
  redis: { image: "redis:7" }
```

Only the preview port is published, and only on localhost. Postgres and Redis are never exposed to the host.

### Agent config

Rendered inside the container, not into the repo:

- `CLAUDE.md` / `AGENTS.md` with the discovered install, test, lint and dev commands, service URLs and the rule "commit to this branch only".
- Agent settings with a permission mode suited to a sandbox, since the container is the boundary.
- MCP config where the project already defines servers.

An existing `CLAUDE.md` stays untouched; the generated part is added as a separate include.

### Lockfile: `berth.lock`

```yaml
imageTag: 3f9a1c
inputs:
  manifest: sha256:ab12…
  lockfiles: { pnpm-lock.yaml: sha256:9c0e… }
  templateVersion: 4
```

The image rebuilds only when one of these hashes changes. A branch that changes its lockfile gets its own image tag; the rest share one.

## Features and CLI commands

Twelve commands cover the whole lifecycle, from scanning a repo to merging an agent's branch.

| Command                                        | What it does                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------- |
| `berth init`                                   | Scan the repo, write `berth.yaml`, generate artifacts, run verification |
| `berth doctor`                                 | Check Docker, free RAM, manifest health, unresolved fields, stale image |
| `berth up <branch> --agent <name> [-p "task"]` | Create the branch, start the environment, launch the agent              |
| `berth ls`                                     | List tasks with status, branch, ports, RAM and last activity            |
| `berth attach <branch>`                        | Open the agent's terminal session                                       |
| `berth logs <branch>`                          | Show agent and service logs                                             |
| `berth open <branch>`                          | Open that branch's preview URL                                          |
| `berth diff <branch>`                          | Show the diff against the base branch                                   |
| `berth review <branch>`                        | Diff, test result, agent summary and preview in one view                |
| `berth merge <branch>`                         | Fetch commits, then merge locally or push and open a PR                 |
| `berth down <branch>`                          | Remove the container, services and volumes                              |
| `berth gc`                                     | Remove orphaned containers, old images and dead volumes                 |

### Features

- **Agent adapters:** Claude Code, Codex, OpenCode, Gemini CLI. Each adapter defines install, auth, start, how to pass a prompt and how to tell "finished" from "waiting".
- **Credential injection:** secrets arrive at run time as env vars or read-only mounts, never in image layers. Build-time tokens like `NPM_TOKEN` use BuildKit secret mounts.
- **Port allocation:** container ports stay standard; host ports come from a reserved range, recorded per task.
- **Per-branch database:** migrate and seed run once into a snapshot. Each new task starts from a copy, so startup takes seconds.
- **Shared caches:** only the package-manager store is shared. `node_modules`, build output and data stay per task.
- **Resource limits:** CPU and memory caps per task plus a global cap. `up` refuses to start when free RAM is short.
- **Network allowlist:** outbound traffic limited to the registries and APIs in the manifest.
- **Status dashboard:** a TUI with every task's state and resource use.
- **Notifications:** desktop or webhook when an agent finishes, waits for input, or stalls for a set time.

## Architecture and tech choices

Build the CLI in TypeScript on Node, shell out to Docker, and keep every agent's clone inside its container with no write access to the host.

### CLI language

|                 | TypeScript / Node                       | Go                     |
| --------------- | --------------------------------------- | ---------------------- |
| Your speed      | Highest                                 | Lower                  |
| Distribution    | `npm i -g`, needs Node                  | Single static binary   |
| Agent ecosystem | Anthropic SDK, MCP SDK, most agent CLIs | Fewer first-party SDKs |
| TUI             | Ink                                     | Bubble Tea, stronger   |
| Contributors    | The target audience writes TypeScript   | Common for infra tools |

Go's main edge is the single binary, but target users already have Node because they run Claude Code. Package a single executable later if non-Node users ask.

### Container backends

One small interface: build, start, exec, logs, stop, stats.

- **Default:** the `docker` and `docker compose` CLIs. Works with Docker Desktop, OrbStack and, mostly, Podman.
- **Optional:** Docker Sandboxes for a microVM boundary; the generated image becomes a custom template.
- **Later:** a remote Docker host over SSH, then Kubernetes. This is the path to running in a client's cloud.

### State

Container labels are the source of truth for what's running. A small SQLite file in the user's state directory holds task metadata: prompt, base commit, ports, timestamps. If it's lost, `berth ls` rebuilds it from labels.

### Branches and sync

Each container holds a real clone, not a bind-mounted worktree.

- **In:** mount the host repo's `.git` read-only, `git clone` from it inside the container, then check out `agent/<task>` from the base commit.
- **Out:** the host pulls. `docker exec` runs `git bundle create` for `base..HEAD`, and the host fetches the bundle into `agent/<task>`.

A misbehaving agent can't touch other branches. The simpler alternative, a writable bare remote per project, gives every agent write access to a shared repo. Prototype the bundle approach first: it's the main technical unknown.

### Plugin model

- **Detectors:** `detect(repoFiles)` returns a partial manifest with confidence and source. One per ecosystem, merged by priority.
- **Agent adapters:** install step, auth, start command, status probe.
- **Backends:** the interface above.

Built-ins use the same interfaces as third-party plugins, loaded as npm packages.

## Roadmap

**Status, 22 December 2026:** Phase 1's commands work (`init`, `up`, `ls`, `attach`, `logs`, `diff`, `down`) with Node and Python detection, the Docker backend, Claude Code and Codex, and bundle-based sync. First real-repo results: a large pnpm and turbo monorepo with 17 workspaces installs and passes about 5,000 tests in a task. Of seven smaller repos of different ages, all scan into valid manifests; five install cleanly, and the other two fail for reasons in the repos themselves (a stale lockfile, Node 6-era dependencies), which berth reports. Decisions made while building it:

- Agent CLIs run on berth's own Node 22 inside the image, so a project pinned to an old Node still gets working agents.
- `init` finds a project in a subfolder, and `workdir` in `berth.yaml` records it.
- A CA from `BERTH_CA_CERT` or `NODE_EXTRA_CA_CERTS` is added to the image, for networks that inspect TLS.
- Task state lives in container labels only; the SQLite file is not needed yet.
- Images set `CI=true` so test runners do not wait in watch mode, and verification stops a test run after 30 minutes (`--test-timeout`).
- A package manager marked `locked: true` drives the commands a rescan derives.

The MVP takes about 6–8 weeks part-time, and each later phase starts only after the previous gate passes.

| Phase               | Duration   | Goal                                                           | Gate to continue                                                                   |
| ------------------- | ---------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 1. MVP              | 6–8 weeks  | 3 agents in parallel on your own Node and Python projects      | `init` works unedited on 8 of 10 test repos; 2 weeks of real use; public repo      |
| 2. Full stack       | 6–8 weeks  | Real apps per branch: services, seeded databases, preview URLs | Fastify + Postgres + Redis in 3 branches; 3 outside users; first blog post         |
| 3. Review and merge | 6–8 weeks  | Cut review time: review, merge, TUI, notifications             | 5 tasks reviewed in one session without a shell; 10 lead interviews                |
| 4. Team and BYOC    | 8–12 weeks | Run on client clouds: remote, Kubernetes and `sbx` backends    | 1 paid pilot, or 3 teams asking for the same feature; otherwise stop after phase 3 |

Durations assume one person at 8–10 hours a week and are estimates.

Each gate is a stop-or-continue decision. Phase 4 starts only with a paid pilot or repeated team demand.

**Scope by phase**

- **MVP:** deterministic Node and Python detectors, Docker backend, Claude Code plus one other agent, `init` `up` `ls` `attach` `diff` `down`, bundle sync. No services yet.
- **Full stack:** Postgres, Redis and MySQL; migrate and seed with snapshots; ports and `open`; verification loop; LLM pass; monorepo targets; `doctor`, `gc`, resource limits.
- **Review and merge:** `review`, `merge` with PRs, TUI, notifications, stuck detection, network allowlist, a Go detector and one JVM or Ruby detector, two more agent adapters.
- **Team and BYOC:** Docker Sandboxes, remote host and Kubernetes backends; shared image cache; cost and concurrency limits; audit log.

## Risks, open questions and validation

Detection accuracy is the make-or-break risk. Competition is the second: don't fight Docker or the agent vendors on sandboxing, and use their sandboxes as backends instead.

### Risks

- **Competition:** Docker and the agent vendors own distribution and may ship per-agent environments. Compete on detection, full-stack environments and review. Even if a vendor ships good auto-detection, the manifest and detectors stay useful as a portable layer across agents.
- **Detection accuracy:** verification proves each manifest by running it, low-confidence values are always shown, and a public suite of real repos runs in CI with its pass rate published.
- **Security:** a container is a weaker boundary than a microVM, so say so plainly and offer the `sbx` backend for untrusted code. Use scoped or short-lived keys where providers allow, plus the network allowlist. Never mount the Docker socket or the host home directory. Keep the LLM pass opt-in and show what it sends.
- **Laptop limits:** RAM runs out first. A 16 GB laptop realistically runs two to four tasks with Postgres and Redis (to be measured). Refuse to over-commit and pause idle services; this is also the honest case for remote backends.

### Open questions

- Does bundle-based sync hold up with large repos, submodules and Git LFS?
- How does an agent get more input mid-task without `attach`?
- Should seed data come only from scripts, or also from a sanitized dump?
- How much overhead do Docker Desktop and OrbStack add on macOS?
- Are BuildKit cache mounts and Postgres snapshots fast enough in practice? Both are untested design choices so far.

### Monetization, most likely first

1. **Consulting:** setting up parallel-agent infrastructure on a client's cloud. Needs nothing beyond the open-source CLI.
2. **Self-hosted control plane:** remote backends, governance, cost limits, audit, licensed per team.
3. **Open-core team features:** shared image cache, shared manifests, review queue, SSO.
4. **Hosted service:** least attractive, crowded and capital-heavy.

### Validation plan

Talk to 5–10 engineering leads before Phase 3 ends. Ask about behaviour, not opinions:

1. How many agents does a developer on your team run at once? What stops them running more?
2. When did parallel agent work last go wrong, and what happened?
3. How do you set up an environment for an agent today? Who maintains it, and how long did it take?
4. Do agents need a running database or other services to do useful work on your codebase?
5. Where does review time go when several agent branches land the same day?
6. Can agent workloads run on laptops, or must they run in your cloud? Who decides?
7. What would security or compliance need to see before allowing this?
8. Have you paid for anything in this area? What, and from which budget?
9. If this existed, what's the first thing you'd need that it doesn't do?

**Keep going if** three or more leads describe the same pain unprompted, at least one offers a pilot or paid setup, and outside users file issues about their own repos. **Stop at the CLI if** interest is polite but nobody changes how they work.
