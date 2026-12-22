// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { basename } from "node:path";
import { parse as parseYaml } from "yaml";
import {
  type AgentName,
  type Command,
  type CommandKind,
  type Manifest,
  type NodePackageManager,
  normalize,
  type PackageManager,
  type Port,
  type Service,
} from "../manifest.js";
import { type CiJob, readGithubJobs } from "./ci.js";
import { detectNode, readJson } from "./node.js";
import { detectPython } from "./python.js";
import { hasProjectAt, projectDirs, type RepoFiles, SubRepo } from "./repo.js";

export interface ScanResult {
  manifest: Manifest;
  /** Files the generated image's dependency layer copies in. Hashed into berth.lock. */
  buildInputs: string[];
}

/** Credentials an agent needs, passed from the host at run time. */
export const AGENT_ENV: Record<AgentName, string[]> = {
  claude: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["OPENAI_API_KEY"],
  shell: [],
};

export interface ScanOptions {
  project?: string;
  agent?: AgentName;
  /** Directory of the project inside the repo. Found automatically when the root holds none. */
  workdir?: string;
  /** A Node package manager locked in berth.yaml: commands are derived from it instead. */
  nodePackageManager?: PackageManager<NodePackageManager>;
}

/** Reads a repository and proposes a berth.yaml. Reads files only: nothing is executed. */
export function scan(fullRepo: RepoFiles, opts: ScanOptions = {}): ScanResult {
  const notes: string[] = [];
  const unresolved: Manifest["unresolved"] = [];
  let workdir = opts.workdir?.replace(/^\.\/|\/$/g, "") || undefined;
  if (!workdir && !hasProjectAt(fullRepo, "")) {
    const candidates = projectDirs(fullRepo);
    if (candidates.length === 1) {
      workdir = candidates[0];
      notes.push(`The project is in ${workdir}/, not at the repository root; commands run there.`);
    } else if (candidates.length > 1) {
      unresolved.push({
        field: "workdir",
        reason: `several projects found (${candidates.join(", ")}); pick one with \`berth init --workdir <dir>\``,
      });
    }
  }
  if (workdir && !hasProjectAt(fullRepo, workdir)) {
    unresolved.push({
      field: "workdir",
      reason: `no package.json or pyproject.toml in ${workdir}`,
    });
  }
  const repo: RepoFiles = workdir ? new SubRepo(fullRepo, workdir) : fullRepo;
  // CI lives at the repository root; a step that runs in the project's directory counts as a root step.
  const jobs = readGithubJobs(fullRepo).map((job) => ({
    ...job,
    steps: job.steps.map((step) => {
      if (!workdir) return step;
      const { workingDirectory, ...rest } = step;
      if (workingDirectory?.replace(/^\.\/|\/$/g, "") === workdir) return rest;
      return workingDirectory ? step : { ...rest, workingDirectory: "." };
    }),
  }));
  const commands: Partial<Record<CommandKind, Command>> = {};
  const osPackages = new Set<string>();
  const buildInputs = new Set<string>();

  const node = detectNode(repo, jobs, opts.nodePackageManager);
  const python = detectPython(repo, jobs);

  const runtime: Manifest["runtime"] = {};
  const packageManager: Manifest["packageManager"] = {};
  let workspaces: string[] = [];

  if (node) {
    runtime.node = node.runtime;
    packageManager.node = node.packageManager;
    workspaces = node.workspaces;
    Object.assign(commands, node.commands);
    notes.push(...node.notes);
    unresolved.push(...node.unresolved);
    for (const f of node.buildInputs) buildInputs.add(f);
    const pw = [
      ...(node.dependencies.get("playwright") ?? []),
      ...(node.dependencies.get("@playwright/test") ?? []),
    ];
    if (pw.length > 0) {
      notes.push(
        `Playwright is used in ${[...new Set(pw)].join(", ")}. Its browsers are not installed: browser tests need \`npx playwright install --with-deps chromium\` in the task.`,
      );
    }
  }
  if (python) {
    runtime.python = python.runtime;
    packageManager.python = python.packageManager;
    for (const f of python.buildInputs) buildInputs.add(f);
    for (const p of python.osPackages) osPackages.add(p);
    notes.push(...python.notes);
    unresolved.push(
      ...python.unresolved.filter((u) => !(node && u.field === "commands.test" && commands.test)),
    );
    for (const [kind, cmd] of Object.entries(python.commands) as [CommandKind, Command][]) {
      const existing = commands[kind];
      if (!existing) commands[kind] = cmd;
      else
        commands[kind] = {
          ...existing,
          run: `${existing.run} && ${cmd.run}`,
          confidence: lower(existing.confidence, cmd.confidence),
        };
    }
  }
  if (!node && !python) {
    unresolved.push({
      field: "runtime",
      reason: "no Node or Python project found; tasks get git and the agent only",
    });
  }

  for (const p of aptPackages(fullRepo, jobs)) osPackages.add(p);

  const services = detectServices(fullRepo, jobs);
  if (Object.keys(services).length > 0) {
    const needs = Object.entries(services)
      .map(
        ([name, s]) =>
          `${name} (${s.image}${s.connect ? `, via ${Object.keys(s.connect).join(", ")}` : ""})`,
      )
      .join("; ");
    notes.push(
      `Services found: ${needs}. Berth does not start services yet, so tests that need them will fail or be skipped in a task.`,
    );
  }

  const env = [...new Set([...envNames(fullRepo), ...(workdir ? envNames(repo) : [])])];
  const agent = opts.agent ?? "claude";
  const ports = detectPorts(repo, workspaces);
  if (commands.dev && ports.length === 0) {
    unresolved.push({
      field: "ports",
      reason: "a dev command exists but no port was found; add one to reach the app from the host",
    });
  }

  const skipped = fullRepo.files.filter((f) =>
    /^\.github\/workflows\/.*(deploy|release|publish)/i.test(f),
  );
  if (skipped.length > 0)
    notes.push(`Ignored deploy and release workflows: ${skipped.join(", ")}.`);

  const manifest = normalize({
    project: opts.project ?? projectName(fullRepo),
    ...(workdir ? { workdir } : {}),
    runtime,
    packageManager,
    osPackages: [...osPackages].sort(),
    commands: orderCommands(commands),
    services,
    env: { required: env, fromHost: AGENT_ENV[agent] },
    ports,
    workspaces,
    agents: { default: agent, install: [agent] },
    resources: { cpus: 2, memory: workspaces.length > 4 ? "6g" : "4g" },
    notes,
    unresolved,
  });
  const inputs = [...buildInputs].map((f) => (workdir ? `${workdir}/${f}` : f)).sort();
  return { manifest, buildInputs: inputs };
}

/** A name Docker accepts in an image and container name: no leading, trailing or doubled separators. */
export function projectName(repo: RepoFiles): string {
  const fromDir = basename(repo.root)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[._-]{2,}/g, "-")
    .replace(/^[._-]|[._-]$/g, "");
  if (fromDir) return fromDir;
  const pkg = readJson<{ name?: string }>(repo, "package.json");
  const fromPkg = (pkg?.name ?? "")
    .replace(/^@[^/]+\//, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[._-]{2,}/g, "-")
    .replace(/^[._-]|[._-]$/g, "");
  return fromPkg || "project";
}

function orderCommands(
  c: Partial<Record<CommandKind, Command>>,
): Partial<Record<CommandKind, Command>> {
  const out: Partial<Record<CommandKind, Command>> = {};
  for (const k of ["install", "typecheck", "lint", "test", "build", "dev"] as const) {
    const v = c[k];
    if (v) out[k] = v;
  }
  return out;
}

function lower(a: Command["confidence"], b: Command["confidence"]): Command["confidence"] {
  const order = ["low", "medium", "high"];
  return order.indexOf(a) <= order.indexOf(b) ? a : b;
}

/** Variable names from .env.example and friends. Values are never read into the manifest. */
function envNames(repo: RepoFiles): string[] {
  const names = new Set<string>();
  for (const f of [".env.example", ".env.sample", ".env.template", ".env.dist"]) {
    for (const line of (repo.read(f) ?? "").split("\n")) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (m?.[1]) names.add(m[1]);
    }
  }
  return [...names];
}

function aptPackages(repo: RepoFiles, jobs: CiJob[]): string[] {
  const out = new Set<string>();
  const collect = (text: string) => {
    for (const m of text.matchAll(/apt(?:-get)?\s+install\s+([^&;|\n\\]+)/g)) {
      for (const word of (m[1] ?? "").split(/\s+/)) {
        if (/^[a-z0-9][a-z0-9.+-]*$/.test(word) && !word.startsWith("-")) out.add(word);
      }
    }
  };
  for (const job of jobs) for (const s of job.steps) if (s.run) collect(s.run);
  // Only Dockerfiles meant for development: a deploy image's build tools are not the dev environment's.
  for (const f of repo.files) {
    if (
      f === "Dockerfile" ||
      f === "Dockerfile.dev" ||
      /^\.devcontainer\/.*Dockerfile[^/]*$/.test(f)
    )
      collect(repo.read(f) ?? "");
  }
  return [...out];
}

function detectServices(repo: RepoFiles, jobs: CiJob[]): Record<string, Service> {
  const services: Record<string, Service> = {};
  for (const job of jobs) {
    for (const svc of job.services) {
      const name = serviceName(svc.name);
      if (!name || services[name]?.image === svc.image) continue;
      const key = services[name] ? serviceName(`${name}-${job.name}`) : name;
      const connect: Record<string, string> = {};
      const envs = [job.env, ...job.steps.map((s) => s.env)];
      for (const env of envs) {
        for (const [k, v] of Object.entries(env)) {
          for (const port of svc.ports) {
            if (new RegExp(`(localhost|127\\.0\\.0\\.1):${port}\\b`).test(v)) {
              connect[k] = v.replace(/(localhost|127\.0\.0\.1)/, key);
            }
          }
        }
      }
      const s: Service = { image: svc.image, source: `${svc.file} (job ${svc.job})` };
      if (svc.ports.length > 0) s.ports = svc.ports;
      if (Object.keys(svc.env).length > 0) s.env = svc.env;
      if (Object.keys(connect).length > 0) s.connect = connect;
      services[key] = s;
    }
  }
  for (const f of repo.files) {
    if (!/(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(f)) continue;
    let doc: unknown;
    try {
      doc = parseYaml(repo.read(f) ?? "");
    } catch {
      continue;
    }
    const svcs = (
      doc as {
        services?: Record<string, { image?: unknown; ports?: unknown; environment?: unknown }>;
      }
    )?.services;
    if (!svcs || typeof svcs !== "object") continue;
    for (const [rawName, s] of Object.entries(svcs)) {
      const name = serviceName(rawName);
      if (typeof s?.image !== "string" || !name || services[name]) continue;
      const svc: Service = { image: s.image, source: f };
      const ports = Array.isArray(s.ports)
        ? s.ports
            .map((p) => Number.parseInt(String(p).split(":").pop() ?? "", 10))
            .filter((n) => n > 0 && n < 65536)
        : [];
      if (ports.length > 0) svc.ports = ports;
      services[name] = svc;
    }
  }
  return services;
}

/** A service's name in the form berth.yaml accepts. */
function serviceName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^[^a-z0-9]+/, "");
}

function detectPorts(repo: RepoFiles, workspaces: string[]): Port[] {
  const ports: Port[] = [];
  const add = (name: string, container: number, source: string) => {
    if (container < 1 || container > 65535 || !Number.isInteger(container)) return;
    if (!ports.some((p) => p.container === container)) ports.push({ name, container, source });
  };
  const dc = readJson<{ forwardPorts?: unknown[] }>(repo, ".devcontainer/devcontainer.json");
  for (const p of dc?.forwardPorts ?? [])
    if (typeof p === "number") add(`port-${p}`, p, ".devcontainer/devcontainer.json");
  for (const dir of ["", ...workspaces]) {
    const path = dir ? `${dir}/package.json` : "package.json";
    const dev = readJson<{ scripts?: Record<string, string> }>(repo, path)?.scripts?.dev;
    const m = dev?.match(/(?:--port[ =]|-p\s+|PORT=)(\d{2,5})\b/);
    if (m?.[1]) add(dir ? basename(dir) : "dev", Number.parseInt(m[1], 10), `${path} scripts.dev`);
  }
  return ports;
}
