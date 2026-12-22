// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { parse, stringify } from "yaml";

/** How sure the scanner is about a value. See docs/plan.md, "Confidence and provenance". */
export type Confidence = "high" | "medium" | "low";
export const CONFIDENCES: readonly Confidence[] = ["high", "medium", "low"];

/** Where a value came from: a file, optionally with a line, or "default". */
export interface Provenance {
  source?: string;
  confidence: Confidence;
  /** Set by a person: a rescan keeps this value as it is. */
  locked?: boolean;
}

export interface Runtime extends Provenance {
  version: string;
}

export type NodePackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type PythonPackageManager = "uv" | "poetry" | "pip";

export interface PackageManager<Name extends string> extends Provenance {
  name: Name;
  version?: string;
}

export interface Command extends Provenance {
  run: string;
}

export const COMMAND_KINDS = ["install", "typecheck", "lint", "test", "build", "dev"] as const;
export type CommandKind = (typeof COMMAND_KINDS)[number];

export interface Service {
  image: string;
  ports?: number[];
  env?: Record<string, string>;
  /** Env vars the app reads to reach this service, with the value to use inside a task. */
  connect?: Record<string, string>;
  source?: string;
}

export interface Port {
  name: string;
  container: number;
  source?: string;
}

export interface Unresolved {
  field: string;
  reason: string;
}

export type AgentName = "claude" | "codex" | "shell";
export const AGENT_NAMES: readonly AgentName[] = ["claude", "codex", "shell"];

export interface Manifest {
  version: 1;
  project: string;
  /** Directory the project lives in, relative to the repo root, when it is not the root itself. */
  workdir?: string;
  runtime: { node?: Runtime; python?: Runtime };
  packageManager: {
    node?: PackageManager<NodePackageManager>;
    python?: PackageManager<PythonPackageManager>;
  };
  osPackages: string[];
  commands: Partial<Record<CommandKind, Command>>;
  /** Detected services. Phase 1 records them but does not start them. */
  services: Record<string, Service>;
  env: {
    /** Names from .env.example and CI that the app expects. Values never go in this file. */
    required: string[];
    /** Names passed from the host's environment into each task at run time, never baked into an image. */
    fromHost: string[];
  };
  ports: Port[];
  /** Workspace package directories in a monorepo, relative to the repo root. */
  workspaces: string[];
  agents: { default: AgentName; install: AgentName[] };
  resources: { cpus: number; memory: string };
  notes: string[];
  unresolved: Unresolved[];
}

export const MANIFEST_FILE = "berth.yaml";

const HEADER = `# berth.yaml: the environment berth builds for every agent task in this repo.
# Written by \`berth init\`. Review it, edit what is wrong, and commit it.
# Set \`locked: true\` on a value to keep your edit when \`berth init --force\` rescans.
# Docs: https://github.com/Paul-Isache/berthyard/blob/main/docs/plan.md
`;

export function serializeManifest(m: Manifest): string {
  return HEADER + stringify(prune(m), { lineWidth: 0 });
}

/** Parses and validates berth.yaml text. Throws ManifestError listing every problem. */
export function parseManifest(text: string): Manifest {
  let data: unknown;
  try {
    data = parse(text);
  } catch (e) {
    throw new ManifestError([`not valid YAML: ${(e as Error).message}`]);
  }
  const errors = validateManifest(data);
  if (errors.length > 0) throw new ManifestError(errors);
  return normalize(data as Manifest);
}

export class ManifestError extends Error {
  constructor(readonly problems: string[]) {
    super(`berth.yaml is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    this.name = "ManifestError";
  }
}

/** Returns every problem found, as "path: message". An empty list means valid. */
export function validateManifest(data: unknown): string[] {
  const errors: string[] = [];
  const err = (path: string, msg: string) => errors.push(`${path}: ${msg}`);

  if (!isObject(data)) return ["(root): expected a mapping"];
  if (data.version !== 1) err("version", "must be 1");
  if (typeof data.project !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(data.project)) {
    err("project", "must be lower case letters, digits, '.', '_' or '-'");
  }

  if (
    data.workdir !== undefined &&
    !(typeof data.workdir === "string" && /^(?!\/)(?!.*\.\.)[^\0]+$/.test(data.workdir))
  ) {
    err("workdir", "must be a path inside the repository, such as apps/api");
  }

  checkOptionalObject(data, "runtime", err, (rt) => {
    for (const key of Object.keys(rt)) {
      if (key !== "node" && key !== "python") err(`runtime.${key}`, "unknown runtime");
    }
    for (const key of ["node", "python"] as const) {
      const r = rt[key];
      if (r === undefined) continue;
      if (!isObject(r)) err(`runtime.${key}`, "expected a mapping");
      else {
        if (typeof r.version !== "string" || !/^\d+(\.\d+){0,2}$/.test(r.version)) {
          err(`runtime.${key}.version`, "must be a version like 22 or 3.12");
        }
        checkProvenance(r, `runtime.${key}`, err);
      }
    }
  });

  checkOptionalObject(data, "packageManager", err, (pm) => {
    const allowed: Record<string, readonly string[]> = {
      node: ["npm", "pnpm", "yarn", "bun"],
      python: ["uv", "poetry", "pip"],
    };
    for (const [eco, value] of Object.entries(pm)) {
      const names = allowed[eco];
      if (!names) {
        err(`packageManager.${eco}`, "must be node or python");
        continue;
      }
      if (!isObject(value)) {
        err(`packageManager.${eco}`, "expected a mapping");
        continue;
      }
      if (typeof value.name !== "string" || !names.includes(value.name)) {
        err(`packageManager.${eco}.name`, `must be one of ${names.join(", ")}`);
      }
      if (value.version !== undefined && typeof value.version !== "string") {
        err(`packageManager.${eco}.version`, "must be a string");
      }
      checkProvenance(value, `packageManager.${eco}`, err);
    }
  });

  checkStringList(data, "osPackages", err, /^[a-z0-9][a-z0-9.+-]*$/);

  checkOptionalObject(data, "commands", err, (cmds) => {
    for (const [kind, value] of Object.entries(cmds)) {
      if (!(COMMAND_KINDS as readonly string[]).includes(kind)) {
        err(`commands.${kind}`, `unknown command; use ${COMMAND_KINDS.join(", ")}`);
        continue;
      }
      if (!isObject(value) || typeof value.run !== "string" || value.run.trim() === "") {
        err(`commands.${kind}.run`, "must be a non-empty string");
        continue;
      }
      checkProvenance(value, `commands.${kind}`, err);
    }
  });

  checkOptionalObject(data, "services", err, (services) => {
    for (const [name, s] of Object.entries(services)) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) err(`services.${name}`, "invalid service name");
      if (!isObject(s) || typeof s.image !== "string" || s.image === "") {
        err(`services.${name}.image`, "must be a non-empty string");
        continue;
      }
      if (s.ports !== undefined && !(Array.isArray(s.ports) && s.ports.every(isPort))) {
        err(`services.${name}.ports`, "must be a list of port numbers");
      }
      for (const key of ["env", "connect"] as const) {
        const v = s[key];
        if (v !== undefined && !isStringMap(v))
          err(`services.${name}.${key}`, "must map names to strings");
      }
    }
  });

  checkOptionalObject(data, "env", err, (env) => {
    for (const key of ["required", "fromHost"]) checkStringList(env, key, err, ENV_NAME, "env.");
  });

  if (data.ports !== undefined) {
    if (!Array.isArray(data.ports)) err("ports", "must be a list");
    else
      data.ports.forEach((p, i) => {
        if (!isObject(p) || typeof p.name !== "string" || !isPort(p.container)) {
          err(`ports[${i}]`, "needs a name and a container port between 1 and 65535");
        }
      });
  }

  checkStringList(data, "workspaces", err, /^(?!\/)(?!.*\.\.)[^\0]+$/);

  checkOptionalObject(data, "agents", err, (agents) => {
    if (agents.default !== undefined && !AGENT_NAMES.includes(agents.default as AgentName)) {
      err("agents.default", `must be one of ${AGENT_NAMES.join(", ")}`);
    }
    if (agents.install !== undefined) {
      if (!Array.isArray(agents.install) || !agents.install.every((a) => AGENT_NAMES.includes(a))) {
        err("agents.install", `must list agents from ${AGENT_NAMES.join(", ")}`);
      }
    }
  });

  checkOptionalObject(data, "resources", err, (r) => {
    if (r.cpus !== undefined && !(typeof r.cpus === "number" && r.cpus > 0 && r.cpus <= 64)) {
      err("resources.cpus", "must be a number between 0 and 64");
    }
    if (r.memory !== undefined && !(typeof r.memory === "string" && /^\d+[mg]$/.test(r.memory))) {
      err("resources.memory", "must look like 4g or 512m");
    }
  });

  checkStringList(data, "notes", err);
  if (data.unresolved !== undefined) {
    if (!Array.isArray(data.unresolved)) err("unresolved", "must be a list");
    else
      data.unresolved.forEach((u, i) => {
        if (!isObject(u) || typeof u.field !== "string" || typeof u.reason !== "string") {
          err(`unresolved[${i}]`, "needs a field and a reason");
        }
      });
  }

  const known = new Set([
    "version",
    "project",
    "workdir",
    "runtime",
    "packageManager",
    "osPackages",
    "commands",
    "services",
    "env",
    "ports",
    "workspaces",
    "agents",
    "resources",
    "notes",
    "unresolved",
  ]);
  for (const key of Object.keys(data)) if (!known.has(key)) err(key, "unknown field");
  return errors;
}

/** Fills defaults so code can rely on every collection being present. */
export function normalize(m: Partial<Manifest> & Pick<Manifest, "project">): Manifest {
  return {
    version: 1,
    project: m.project,
    ...(m.workdir ? { workdir: m.workdir } : {}),
    runtime: m.runtime ?? {},
    packageManager: m.packageManager ?? {},
    osPackages: m.osPackages ?? [],
    commands: m.commands ?? {},
    services: m.services ?? {},
    env: { required: m.env?.required ?? [], fromHost: m.env?.fromHost ?? [] },
    ports: m.ports ?? [],
    workspaces: m.workspaces ?? [],
    agents: {
      default: m.agents?.default ?? "claude",
      install: m.agents?.install ?? [m.agents?.default ?? "claude"],
    },
    resources: { cpus: m.resources?.cpus ?? 2, memory: m.resources?.memory ?? "4g" },
    notes: m.notes ?? [],
    unresolved: m.unresolved ?? [],
  };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

type ErrFn = (path: string, msg: string) => void;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isPort(v: unknown): v is number {
  return Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 65535;
}

function isStringMap(v: unknown): boolean {
  return isObject(v) && Object.values(v).every((x) => typeof x === "string");
}

function checkOptionalObject(
  parent: Record<string, unknown>,
  key: string,
  err: ErrFn,
  each: (v: Record<string, unknown>) => void,
): void {
  const v = parent[key];
  if (v === undefined) return;
  if (!isObject(v)) err(key, "expected a mapping");
  else each(v);
}

function checkStringList(
  parent: Record<string, unknown>,
  key: string,
  err: ErrFn,
  pattern?: RegExp,
  prefix = "",
): void {
  const v = parent[key];
  if (v === undefined) return;
  if (!Array.isArray(v)) {
    err(prefix + key, "must be a list");
    return;
  }
  v.forEach((item, i) => {
    if (typeof item !== "string" || (pattern && !pattern.test(item))) {
      err(`${prefix}${key}[${i}]`, `invalid value ${JSON.stringify(item)}`);
    }
  });
}

function checkProvenance(v: Record<string, unknown>, path: string, err: ErrFn): void {
  if (!CONFIDENCES.includes(v.confidence as Confidence)) {
    err(`${path}.confidence`, "must be high, medium or low");
  }
  if (v.source !== undefined && typeof v.source !== "string")
    err(`${path}.source`, "must be a string");
  if (v.locked !== undefined && typeof v.locked !== "boolean")
    err(`${path}.locked`, "must be true or false");
}

/** Drops empty collections and undefined values so berth.yaml stays short. */
function prune(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prune);
  if (!isObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    const p = prune(v);
    if (Array.isArray(p) && p.length === 0 && !["unresolved"].includes(k)) continue;
    if (isObject(p) && Object.keys(p).length === 0 && k !== "commands") continue;
    out[k] = p;
  }
  return out;
}
