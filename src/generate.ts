// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { parse, stringify } from "yaml";
import type { AgentName, Manifest } from "./manifest.js";
import { serializeManifest } from "./manifest.js";
import { isSecretFile } from "./scan/repo.js";

/** Bump when generated files change in a way that needs a new image. */
export const TEMPLATE_VERSION = 5;
export const LOCK_FILE = "berth.lock";
export const ARTIFACT_DIR = ".berth";

export interface Lock {
  imageTag: string;
  templateVersion: number;
  inputs: Record<string, string>;
}

/** Hashes berth.yaml, the dependency manifests and the template version into an image tag. */
export function computeLock(
  manifest: Manifest,
  buildInputs: string[],
  read: (path: string) => Buffer | undefined,
): Lock {
  const inputs: Record<string, string> = {
    "berth.yaml": sha256(serializeManifest(withoutNotes(manifest))),
  };
  for (const f of [...buildInputs].sort()) {
    const content = read(f);
    if (content !== undefined) inputs[f] = sha256(content);
  }
  const all = createHash("sha256");
  all.update(`template:${TEMPLATE_VERSION}\n`);
  for (const [k, v] of Object.entries(inputs)) all.update(`${k}:${v}\n`);
  return { imageTag: all.digest("hex").slice(0, 12), templateVersion: TEMPLATE_VERSION, inputs };
}

export function serializeLock(lock: Lock): string {
  return `# berth.lock: written by berth. Commit it next to berth.yaml.\n# The image is rebuilt only when one of these hashes changes.\n${stringify(lock, { lineWidth: 0 })}`;
}

export function parseLock(text: string): Lock | undefined {
  try {
    const l = parse(text) as Lock;
    return typeof l?.imageTag === "string" ? l : undefined;
  } catch {
    return undefined;
  }
}

export function imageName(manifest: Manifest, lock: Lock): string {
  return `berth/${manifest.project}:${lock.imageTag}`;
}

/** Notes and unresolved items describe the scan; editing them must not force a rebuild. */
function withoutNotes(m: Manifest): Manifest {
  return { ...m, notes: [], unresolved: [] };
}

function sha256(data: string | Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

const BASE_PACKAGES = [
  "bash",
  "ca-certificates",
  "curl",
  "git",
  "less",
  "procps",
  "ripgrep",
  "tmux",
  "xz-utils",
];
/** Agent CLIs always run on their own Node, so a project on an old Node version still gets working agents. */
const AGENT_NODE = "22";
const AGENT_NODE_HOME = "/opt/berth/node";

/** The official image that carries a given Node version, on the newest Debian it was published for. */
export function nodeImage(version: string): string {
  const major = Number.parseInt(version, 10);
  if (major >= 18) return `node:${version}-bookworm-slim`;
  if (major >= 14) return `node:${version}-bullseye-slim`;
  if (major >= 10) return `node:${version}-buster-slim`;
  return `node:${version}-slim`;
}

export function pythonImage(version: string): string {
  const minor = Number.parseInt(version.split(".")[1] ?? "0", 10);
  return minor >= 8 ? `python:${version}-slim-bookworm` : `python:${version}-slim-bullseye`;
}

export interface HostOptions {
  /** A PEM file with extra certificate authorities, for networks that inspect TLS. */
  caCert?: string | undefined;
}

/**
 * The extra certificate authority to trust inside tasks: BERTH_CA_CERT, else NODE_EXTRA_CA_CERTS,
 * which corporate machines behind a TLS-inspecting proxy usually set already.
 */
export function hostCaCert(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const key of ["BERTH_CA_CERT", "NODE_EXTRA_CA_CERTS"]) {
    const path = env[key];
    if (path && existsSync(path)) return path;
  }
  return undefined;
}

const SYSTEM_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";

/** The Dockerfile for a manifest. Layers go from least to most often changed. */
export function dockerfile(m: Manifest, host: HostOptions = {}): string {
  const node = m.runtime.node?.version;
  const python = m.runtime.python?.version;
  const base = python ? pythonImage(python) : "debian:bookworm-slim";
  const packages = [...new Set([...BASE_PACKAGES, ...m.osPackages])].sort();
  const pm = m.packageManager.node;
  const globalNpm: string[] = [];
  if (pm?.name === "pnpm") globalNpm.push(`pnpm${pm.version ? `@${pm.version}` : ""}`);
  // The Node images link /usr/local/bin/yarn to /opt, which is not copied: replace the dangling link.
  // Yarn 1 also runs a repo's pinned Yarn through yarnPath.
  const needsYarn = pm?.name === "yarn";
  if (pm?.name === "bun") globalNpm.push(`bun${pm.version ? `@${pm.version}` : ""}`);
  const agentPkgs = m.agents.install
    .map((a) => AGENT_PACKAGES[a])
    .filter((x): x is string => Boolean(x));
  const pyPm = m.packageManager.python;
  const depsDir = m.workdir ? `/opt/berth/deps/${m.workdir}` : "/opt/berth/deps";
  // A login shell (`bash -l`, every tmux window) runs /etc/profile, which resets PATH: put ours back.
  const userPath = `${python ? "/opt/berth/venv/bin:" : ""}/home/agent/.local/bin`;
  const runtimes = [node ? `Node ${node}` : "", python ? `Python ${python}` : ""]
    .filter(Boolean)
    .join(", ");

  const lines = [
    "# syntax=docker/dockerfile:1",
    "# Generated by berth from berth.yaml. Do not edit: change berth.yaml and run `berth init --force`.",
    `FROM ${base}`,
    "# CI=true makes test runners such as Jest and Vitest run once instead of watching for changes.",
    "ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 CI=true",
    ...(host.caCert
      ? [
          "# The host's extra certificate authority, for a network that inspects TLS (not part of berth.lock)",
          "COPY extra-ca.crt /usr/local/share/ca-certificates/berth-extra.crt",
          `ENV NODE_EXTRA_CA_CERTS=${SYSTEM_BUNDLE} SSL_CERT_FILE=${SYSTEM_BUNDLE} REQUESTS_CA_BUNDLE=${SYSTEM_BUNDLE} PIP_CERT=${SYSTEM_BUNDLE}`,
        ]
      : []),
    "",
    "# 1. OS packages",
    "RUN apt-get update \\",
    ` && apt-get install -y --no-install-recommends ${packages.join(" ")} \\`,
    ...(host.caCert ? [" && update-ca-certificates \\"] : []),
    " && rm -rf /var/lib/apt/lists/*",
    "",
    `# 2. The project's runtimes${runtimes ? `: ${runtimes}` : ": none found"}`,
  ];
  if (node) lines.push(`COPY --from=${nodeImage(node)} /usr/local/ /usr/local/`);
  if (python) {
    const tool = pyPm?.name === "uv" ? "uv" : pyPm?.name === "poetry" ? "poetry" : undefined;
    if (tool) lines.push(`RUN python -m pip install --no-cache-dir ${tool}`);
  }
  if (globalNpm.length > 0)
    lines.push(`RUN npm install --global --no-fund --no-audit ${globalNpm.join(" ")}`);
  if (needsYarn)
    lines.push(
      "RUN rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg && npm install --global --no-fund --no-audit yarn",
    );
  lines.push(
    "",
    `# 3. Agent CLIs, on berth's own Node ${AGENT_NODE} so they never depend on the project's`,
    `COPY --from=${nodeImage(AGENT_NODE)} /usr/local/ ${AGENT_NODE_HOME}/`,
    "COPY berth-wrap-agents /usr/local/bin/",
  );
  if (agentPkgs.length > 0) {
    lines.push(
      `RUN ${AGENT_NODE_HOME}/bin/node ${AGENT_NODE_HOME}/bin/npm install --global --prefix ${AGENT_NODE_HOME} --no-fund --no-audit ${agentPkgs.join(" ")} \\`,
      ` && berth-wrap-agents ${agentPkgs.join(" ")}`,
    );
  }
  lines.push(
    "",
    "# 4. The agent user and the agent's notes",
    "RUN (userdel --remove node 2>/dev/null || true) \\",
    " && useradd --create-home --uid 1000 --shell /bin/bash agent \\",
    " && mkdir -p /workspace /opt/berth/deps && chown -R agent:agent /workspace /opt/berth/deps \\",
    ` && printf '%s\\n' 'case ":$PATH:" in *":/home/agent/.local/bin:"*) ;; *) export PATH="${userPath}:$PATH" ;; esac' > /etc/profile.d/berth.sh`,
    "COPY --chown=agent:agent home/ /home/agent/",
    "USER agent",
  );
  if (python) {
    lines.push(
      "ENV VIRTUAL_ENV=/opt/berth/venv UV_PROJECT_ENVIRONMENT=/opt/berth/venv POETRY_VIRTUALENVS_CREATE=false",
    );
    lines.push(`ENV PATH="${userPath}:$PATH"`);
    lines.push(
      "USER root",
      "RUN mkdir -p /opt/berth/venv && chown agent:agent /opt/berth/venv",
      "USER agent",
    );
    lines.push("RUN python -m venv /opt/berth/venv");
  } else {
    lines.push(`ENV PATH="${userPath}:$PATH"`);
  }
  lines.push(
    "",
    "# 5. Dependency caches, from the lockfiles only, so code changes never invalidate this layer",
    "COPY --chown=agent:agent deps/ /opt/berth/deps/",
    `WORKDIR ${depsDir}`,
    `RUN ${warmCommand(m)}`,
    "",
    "# 6. The start script, last: changing it rebuilds nothing above",
    "COPY berth-start /usr/local/bin/",
    "WORKDIR /workspace",
    'ENTRYPOINT ["/usr/local/bin/berth-start"]',
    "",
  );
  return lines.filter((l, i) => l !== "" || lines[i - 1] !== "").join("\n");
}

/** Puts each agent CLI on PATH with a wrapper that runs it on berth's Node, or directly when it is native. */
export const WRAP_SCRIPT = `#!/bin/sh
# berth-wrap-agents: written by berth. Runs as root while the image builds.
set -eu
NODE_HOME=${AGENT_NODE_HOME}
for pkg in "$@"; do
  dir="$NODE_HOME/lib/node_modules/$pkg"
  "$NODE_HOME/bin/node" -e '
    const p = require(process.argv[1] + "/package.json");
    const bin = typeof p.bin === "string" ? { [p.name.split("/").pop()]: p.bin } : p.bin || {};
    for (const [name, rel] of Object.entries(bin)) console.log(name + " " + rel);
  ' "$dir" | while read -r name rel; do
    target="$dir/$rel"
    case "$rel" in
      *.js|*.mjs|*.cjs) script=1 ;;
      *) if head -c 2 "$target" | grep -q '#!'; then script=1; else script=0; fi ;;
    esac
    if [ "$script" = 1 ]; then
      printf '#!/bin/sh\nexec %s %s "$@"\n' "$NODE_HOME/bin/node" "$target" > "/usr/local/bin/$name"
    else
      printf '#!/bin/sh\nexec %s "$@"\n' "$target" > "/usr/local/bin/$name"
    fi
    chmod 755 "/usr/local/bin/$name"
    echo "berth: $name -> $target"
  done
done
`;

export const AGENT_PACKAGES: Record<AgentName, string | undefined> = {
  claude: "@anthropic-ai/claude-code",
  codex: "@openai/codex",
  shell: undefined,
};

/** Fills the package caches without running install scripts. Never fails the build. */
export function warmCommand(m: Manifest): string {
  const steps: string[] = [];
  const pm = m.packageManager.node;
  if (pm) {
    switch (pm.name) {
      case "pnpm":
        steps.push("pnpm fetch");
        break;
      case "npm":
        steps.push(
          "(npm ci --ignore-scripts --no-audit --no-fund || npm install --ignore-scripts --no-audit --no-fund)",
          "rm -rf node_modules",
        );
        break;
      case "yarn":
        steps.push(
          "(yarn install --frozen-lockfile --ignore-scripts || yarn install --immutable --mode=skip-build)",
          "rm -rf node_modules",
        );
        break;
      case "bun":
        steps.push("bun install --frozen-lockfile --ignore-scripts", "rm -rf node_modules");
        break;
    }
  }
  const py = m.packageManager.python;
  if (py?.name === "uv") steps.push("uv sync --frozen --no-install-project");
  if (py?.name === "poetry") steps.push("poetry install --no-root --no-interaction");
  if (py?.name === "pip" && /-r /.test(m.commands.install?.run ?? "")) {
    const reqs = [...(m.commands.install?.run ?? "").matchAll(/-r (\S+)/g)]
      .map((x) => `-r ${x[1]}`)
      .join(" ");
    steps.push(`python -m pip install --no-cache-dir ${reqs}`);
  }
  if (steps.length === 0) return 'echo "berth: no dependencies to warm"';
  return `(${steps.join(" && ")}) || echo "berth: warming the dependency cache failed; each task will install from scratch"`;
}

/** The script each container runs first: clone, install, then start the agent in tmux. */
export const START_SCRIPT = `#!/usr/bin/env bash
# berth-start: prepares /workspace and starts the agent. Written by berth; runs inside the task container.
set -uo pipefail
STATE="$HOME/.berth"
mkdir -p "$STATE"
exec > >(tee -a "$STATE/start.log") 2>&1
status() { echo "$1" > "$STATE/status"; echo "berth: $1"; }
park() { status "failed: $1"; [ "\${BERTH_MODE:-task}" = verify ] && exit 2; exec sleep infinity; }

git config --global --add safe.directory '*'
git config --global user.name "\${BERTH_GIT_NAME:-berth agent}"
git config --global user.email "\${BERTH_GIT_EMAIL:-agent@berth.invalid}"

if [ ! -d /workspace/.git ]; then
  status cloning
  git clone --quiet --no-checkout /berth/host-git /workspace || park clone
  cd /workspace || park clone
  git checkout --quiet -b "$BERTH_BRANCH" "$BERTH_BASE" || park checkout
  git remote remove origin
fi
cd /workspace || park workspace

PROJECT_DIR="/workspace/\${BERTH_WORKDIR:-.}"
status installing
if (cd "$PROJECT_DIR" && bash -lc "$BERTH_INSTALL") > "$STATE/install.log" 2>&1; then
  echo ok > "$STATE/install"
else
  echo failed > "$STATE/install"
  echo "berth: the install command failed; last lines:"
  tail -n 20 "$STATE/install.log"
fi

if [ "\${BERTH_MODE:-task}" = verify ]; then
  [ "$(cat "$STATE/install")" = ok ] || { status "failed: install"; exit 10; }
  if [ -z "\${BERTH_TEST:-}" ]; then status "verified: no test command"; exit 0; fi
  status testing
  limit="\${BERTH_TEST_TIMEOUT:-1800}"
  SECONDS=0
  (cd "$PROJECT_DIR" && timeout --kill-after=10 "$limit" bash -lc "$BERTH_TEST")
  code=$?
  echo "$code" > "$STATE/test"
  if [ "$code" -eq 0 ]; then status "verified"; exit 0; fi
  # 137 is also what a test killed for using too much memory gives: a timeout only once the time is up.
  if [ "$code" -eq 124 ] || { [ "$code" -eq 137 ] && [ "$SECONDS" -ge "$limit" ]; }; then
    status "tests timed out"
    exit 21
  fi
  status "tests failed"
  exit 20
fi

case "\${BERTH_AGENT:-shell}" in
  claude) cmd='claude --dangerously-skip-permissions \${BERTH_PROMPT:+"$BERTH_PROMPT"}' ;;
  codex) cmd='codex --dangerously-bypass-approvals-and-sandbox \${BERTH_PROMPT:+"$BERTH_PROMPT"}' ;;
  *) cmd='true' ;;
esac
printf '%s\\n' "cd /workspace" "$cmd" 'exec bash -l' > "$STATE/agent.sh"
tmux new-session -d -s agent -x 220 -y 50 -c /workspace "bash $STATE/agent.sh"
status ready
exec sleep infinity
`;

/** What every agent is told about its environment. Goes to ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md. */
export function agentNotes(m: Manifest): string {
  const cmds = Object.entries(m.commands)
    .map(([k, c]) => `- ${k}: \`${c.run}\``)
    .join("\n");
  const services = Object.keys(m.services);
  return [
    "# Working in a berth task",
    "",
    "You are one of several agents, each in its own container with its own clone of the repository in /workspace.",
    "",
    "- Work only on the current branch. Never push, and never switch to another branch.",
    "- Commit your work with clear messages. berth copies your commits back to the host when the person runs `berth diff` or `berth down`; uncommitted changes stay behind.",
    "- The repository's own instructions (CLAUDE.md, AGENTS.md in /workspace) still apply.",
    "",
    m.workdir
      ? `## Commands found for this repository (run them in /workspace/${m.workdir})`
      : "## Commands found for this repository",
    "",
    cmds || "- none found",
    "",
    services.length > 0
      ? `## Services\n\nThis project uses ${services.join(", ")}, but they are not running in this task yet. Tests that need them will fail; say so rather than trying to fix it.\n`
      : "",
  ].join("\n");
}

/** Claude Code settings so it starts without first-run questions inside the sandbox. */
export const CLAUDE_STATE = `${JSON.stringify(
  {
    hasCompletedOnboarding: true,
    bypassPermissionsModeAccepted: true,
    projects: {
      "/workspace": { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true },
    },
  },
  null,
  2,
)}\n`;

export const TMUX_CONF = `set -g focus-events on
set -g history-limit 50000
set -g status-right "berth "
`;

export const CLAUDE_SETTINGS = `${JSON.stringify({ skipDangerousModePermissionPrompt: true }, null, 2)}\n`;

/** Writes .berth/Dockerfile and its build context. The context holds manifests only, never source code. */
export function writeArtifacts(
  root: string,
  m: Manifest,
  buildInputs: string[],
  host: HostOptions = { caCert: hostCaCert() },
): { dockerfile: string; context: string } {
  const dir = join(root, ARTIFACT_DIR);
  const context = join(dir, "context");
  rmSync(context, { recursive: true, force: true });
  mkdirSync(join(context, "deps"), { recursive: true });
  for (const f of buildInputs) {
    const src = buildInputPath(root, f);
    if (!src) continue;
    const dest = join(context, "deps", f);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
  }
  writeFileSync(join(context, "berth-start"), START_SCRIPT, { mode: 0o755 });
  writeFileSync(join(context, "berth-wrap-agents"), WRAP_SCRIPT, { mode: 0o755 });
  const notes = agentNotes(m);
  for (const [path, content] of [
    [".claude/CLAUDE.md", notes],
    [".codex/AGENTS.md", notes],
    [".claude.json", CLAUDE_STATE],
    [".claude/settings.json", CLAUDE_SETTINGS],
    [".tmux.conf", TMUX_CONF],
  ] as const) {
    const dest = join(context, "home", path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  const dockerfilePath = join(dir, "Dockerfile");
  if (host.caCert) copyFileSync(host.caCert, join(context, "extra-ca.crt"));
  writeFileSync(dockerfilePath, dockerfile(m, host));
  writeFileSync(join(dir, ".gitignore"), "# Generated by berth. Rebuilt from berth.yaml.\n*\n");
  return { dockerfile: dockerfilePath, context };
}

/**
 * The file to read for a build input, or undefined when it must not go into an image: a path that
 * leaves the repository (also through a symbolic link), a file that may hold secrets, or one that
 * is missing. Build inputs come from berth.lock, which a repository's author controls.
 */
export function buildInputPath(root: string, path: string): string | undefined {
  if (path.startsWith("/") || path.split(/[\\/]/).includes("..") || isSecretFile(path))
    return undefined;
  try {
    const real = realpathSync(join(root, path));
    if (!real.startsWith(realpathSync(root) + sep) || !statSync(real).isFile()) return undefined;
    return real;
  } catch {
    return undefined;
  }
}

export function readBuildInput(root: string): (path: string) => Buffer | undefined {
  return (path) => {
    const src = buildInputPath(root, path);
    if (!src) return undefined;
    try {
      return readFileSync(src);
    } catch {
      return undefined;
    }
  };
}
