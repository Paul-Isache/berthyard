// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { parse as parseYaml } from "yaml";
import type {
  Command,
  CommandKind,
  NodePackageManager,
  PackageManager,
  Runtime,
} from "../manifest.js";
import { type CiJob, resolveExpr } from "./ci.js";
import { globToRegExp, type RepoFiles } from "./repo.js";
import { decide, majorOf, type Signal } from "./signals.js";

export interface PackageJson {
  name?: string;
  packageManager?: string;
  engines?: { node?: string };
  scripts?: Record<string, string>;
  workspaces?: string[] | { packages?: string[] };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

export interface NodeFindings {
  runtime: Runtime;
  packageManager: PackageManager<NodePackageManager>;
  commands: Partial<Record<CommandKind, Command>>;
  workspaces: string[];
  /** Files the dependency layer of the image needs: manifests and lockfiles. */
  buildInputs: string[];
  /** Every dependency name used anywhere in the repo, for hints such as Playwright. */
  dependencies: Map<string, string[]>;
  notes: string[];
  unresolved: { field: string; reason: string }[];
}

const LOCKFILES: Record<string, NodePackageManager> = {
  "pnpm-lock.yaml": "pnpm",
  "yarn.lock": "yarn",
  "bun.lock": "bun",
  "bun.lockb": "bun",
  "package-lock.json": "npm",
  "npm-shrinkwrap.json": "npm",
};

export function readJson<T>(repo: RepoFiles, path: string): T | undefined {
  const text = repo.read(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

export function detectNode(
  repo: RepoFiles,
  jobs: CiJob[],
  /** A package manager a person chose in berth.yaml; the scan then derives commands from it. */
  chosen?: PackageManager<NodePackageManager>,
): NodeFindings | undefined {
  const pkg = readJson<PackageJson>(repo, "package.json");
  if (!pkg) return undefined;
  const notes: string[] = [];
  const unresolved: NodeFindings["unresolved"] = [];

  // Package manager: the packageManager field, then lockfiles, then CI setup actions.
  const pmSignals: Signal[] = [];
  let pmVersion: string | undefined;
  if (pkg.packageManager) {
    const [name, version] = pkg.packageManager.split("@");
    if (name && name in { npm: 1, pnpm: 1, yarn: 1, bun: 1 }) {
      pmSignals.push({ value: name, source: "package.json packageManager" });
      pmVersion = version?.split("+")[0];
    }
  }
  const lockfiles = Object.keys(LOCKFILES).filter((f) => repo.has(f));
  for (const f of lockfiles) pmSignals.push({ value: LOCKFILES[f] as string, source: f });
  for (const job of jobs) {
    for (const step of job.steps) {
      const m = step.uses?.match(/^(pnpm\/action-setup|oven-sh\/setup-bun)@/);
      if (m)
        pmSignals.push({ value: m[1]?.startsWith("pnpm") ? "pnpm" : "bun", source: step.file });
    }
  }
  const pmDecided = chosen
    ? { value: chosen.name, source: chosen.source ?? "berth.yaml", confidence: chosen.confidence }
    : decide(dedupe(pmSignals));
  const pmName = (pmDecided?.value ?? "npm") as NodePackageManager;
  const packageManager: PackageManager<NodePackageManager> = chosen
    ? { ...chosen }
    : {
        name: pmName,
        source: pmDecided?.source ?? "default",
        confidence: pmDecided?.confidence ?? "low",
      };
  if (pmVersion && !chosen) packageManager.version = pmVersion;
  const otherLocks = lockfiles.filter((f) => LOCKFILES[f] !== pmName);
  if (otherLocks.length > 0) {
    notes.push(
      `${otherLocks.join(" and ")} ${otherLocks.length > 1 ? "are" : "is"} also present; berth uses ${pmName} (${packageManager.source}) and ignores ${otherLocks.length > 1 ? "them" : "it"}.`,
    );
  }
  if (!pmDecided)
    unresolved.push({
      field: "packageManager.node",
      reason: "no lockfile or packageManager field; assumed npm",
    });

  // Runtime version: version files, CI setup-node, engines, Dockerfiles.
  const vSignals: Signal[] = [];
  for (const f of [".nvmrc", ".node-version"]) {
    const v = repo.read(f)?.trim();
    if (v && !/^(lts|node)/i.test(v)) vSignals.push({ value: v.replace(/^v/, ""), source: f });
  }
  const tv = repo.read(".tool-versions")?.match(/^nodejs\s+(\S+)/m)?.[1];
  if (tv) vSignals.push({ value: tv, source: ".tool-versions" });
  for (const job of jobs) {
    for (const step of job.steps) {
      if (!step.uses?.startsWith("actions/setup-node@")) continue;
      const raw = step.with["node-version"];
      const v = raw ? resolveExpr(raw, step.env, job.matrix) : undefined;
      if (v && /\d/.test(v)) vSignals.push({ value: v, source: step.file });
    }
  }
  const engines = pkg.engines?.node;
  if (engines && majorOf(engines))
    vSignals.push({ value: engines, source: "package.json engines" });
  const versionDecided = decide(
    dedupe(vSignals, (v) => majorOf(v) ?? v),
    (v) => majorOf(v) ?? v,
  );
  const nodeVersion = versionDecided ? (exactOrMajor(versionDecided.value) ?? "22") : "22";
  const runtime: Runtime = {
    version: nodeVersion,
    source: versionDecided?.source ?? "default",
    confidence: versionDecided?.confidence ?? "low",
  };
  if (versionDecided?.conflict) notes.push(`Node version: ${versionDecided.conflict}.`);
  if (!versionDecided)
    unresolved.push({
      field: "runtime.node.version",
      reason: "no .nvmrc, engines or CI node-version found; assumed 22",
    });

  // Workspaces.
  const globs = workspaceGlobs(repo, pkg);
  const workspaceDirs = new Set<string>();
  const regexes = globs.filter((g) => !g.startsWith("!")).map(globToRegExp);
  const excluded = globs.filter((g) => g.startsWith("!")).map((g) => globToRegExp(g.slice(1)));
  for (const f of repo.files) {
    if (!f.endsWith("/package.json")) continue;
    const dir = f.slice(0, -"/package.json".length);
    if (regexes.some((r) => r.test(dir)) && !excluded.some((r) => r.test(dir)))
      workspaceDirs.add(dir);
  }
  const workspaces = [...workspaceDirs].sort();

  // Dependencies across the root and every workspace.
  const dependencies = new Map<string, string[]>();
  for (const dir of ["", ...workspaces]) {
    const p = readJson<PackageJson>(repo, dir ? `${dir}/package.json` : "package.json");
    if (!p) continue;
    for (const deps of [p.dependencies, p.devDependencies, p.optionalDependencies]) {
      for (const name of Object.keys(deps ?? {})) {
        const where = dependencies.get(name) ?? [];
        where.push(dir || ".");
        dependencies.set(name, where);
      }
    }
  }

  // Commands: CI first, then package.json scripts.
  const commands = nodeCommands(pkg, pmName, packageManager.version, jobs, repo);
  if (!commands.test) {
    const placeholder = isPlaceholderScript(pkg.scripts?.test);
    unresolved.push({
      field: "commands.test",
      reason: placeholder
        ? "package.json has only npm's placeholder test script, which always fails"
        : "no test script in package.json and none in CI",
    });
  }

  // Build inputs for the dependency layer.
  const buildInputs = new Set<string>(["package.json"]);
  for (const f of lockfiles.filter((l) => LOCKFILES[l] === pmName)) buildInputs.add(f);
  for (const f of [".npmrc", "pnpm-workspace.yaml", ".yarnrc.yml", ".yarnrc", "bunfig.toml"]) {
    if (!repo.has(f)) continue;
    if (hasLiteralCredential(repo.read(f) ?? "")) {
      notes.push(
        `${f} holds a registry credential, so it is left out of the image; private packages will not be in the package cache.`,
      );
    } else buildInputs.add(f);
  }
  for (const dir of workspaces) buildInputs.add(`${dir}/package.json`);
  for (const f of repo.files) {
    if (
      f.startsWith(".yarn/releases/") ||
      f.startsWith(".yarn/plugins/") ||
      f.startsWith("patches/")
    )
      buildInputs.add(f);
  }

  return {
    runtime,
    packageManager,
    commands,
    workspaces,
    buildInputs: [...buildInputs].sort(),
    dependencies,
    notes,
    unresolved,
  };
}

/** A registry token written out in a config file, rather than read from the environment as `${NPM_TOKEN}`. */
export function hasLiteralCredential(text: string): boolean {
  return /(_authToken|_auth|_password|npmAuthToken|npmAuthIdent)["']?\s*[=:]\s*["']?(?!\$\{)[^\s"']/.test(
    text,
  );
}

function workspaceGlobs(repo: RepoFiles, pkg: PackageJson): string[] {
  const out: string[] = [];
  const ws = pkg.workspaces;
  if (Array.isArray(ws)) out.push(...ws);
  else if (ws?.packages) out.push(...ws.packages);
  const pnpmWs = repo.read("pnpm-workspace.yaml");
  if (pnpmWs) {
    try {
      const doc = parseYaml(pnpmWs) as { packages?: unknown };
      if (Array.isArray(doc?.packages))
        out.push(...doc.packages.filter((p): p is string => typeof p === "string"));
    } catch {
      // ignore a malformed workspace file; the install will say what is wrong
    }
  }
  return out;
}

/** Keeps an exact version like "22.11.0" or "22.11"; turns a range or alias into its major. */
function exactOrMajor(v: string): string | undefined {
  const clean = v.trim().replace(/^v/, "");
  if (/^\d+(\.\d+){0,2}$/.test(clean)) return clean;
  return majorOf(clean);
}

export function scriptCommand(pm: NodePackageManager, script: string): string {
  switch (pm) {
    case "npm":
      return script === "test" ? "npm test" : `npm run ${script}`;
    case "bun":
      return `bun run ${script}`;
    default:
      return `${pm} ${script}`;
  }
}

export function installCommand(
  pm: NodePackageManager,
  version: string | undefined,
  repo: RepoFiles,
): string {
  switch (pm) {
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn": {
      const berry =
        repo.has(".yarnrc.yml") || (version !== undefined && Number.parseInt(version, 10) >= 2);
      return berry ? "yarn install --immutable" : "yarn install --frozen-lockfile";
    }
    case "bun":
      return "bun install --frozen-lockfile";
    default:
      return repo.has("package-lock.json") || repo.has("npm-shrinkwrap.json")
        ? "npm ci"
        : "npm install";
  }
}

const KIND_SCRIPTS: Record<Exclude<CommandKind, "install">, string[]> = {
  typecheck: ["typecheck", "type-check", "check-types", "tsc"],
  lint: ["lint"],
  test: ["test"],
  build: ["build"],
  dev: ["dev", "start:dev", "serve"],
};

const NODE_TOOL = /^(npx\s+|pnpm\s+|npm\s+|yarn\s+|bun\s+|bunx\s+)/;

/** Classifies a single-line CI command into a command kind, or undefined for anything narrower. */
export function classifyNodeRun(run: string): CommandKind | undefined {
  // An unresolved `${{ matrix.x }}` means nothing in a task.
  if (run.includes("\n") || run.includes("${{") || !NODE_TOOL.test(run)) return undefined;
  if (
    /(--filter|\s-F\s|\bexec\b|e2e|integration|smoke|scale|playwright|deploy|publish|release|openapi|synth)/.test(
      run,
    )
  ) {
    return undefined;
  }
  const install = run.match(/^(?:pnpm|npm|yarn|bun)\s+(?:install|ci|i)((?:\s+\S+)*)$/);
  if (install) {
    // `npm install -g pnpm` or `npm install some-package` sets up a tool: it is not the project's install.
    const args = (install[1] ?? "").trim().split(/\s+/).filter(Boolean);
    const projectInstall = args.every((a) => a.startsWith("-") && !/^(-g|--global)$/.test(a));
    return projectInstall ? "install" : undefined;
  }
  if (/\btype-?check\b|\btsc\b/.test(run)) return "typecheck";
  if (/\blint\b|biome\s+(check|lint|ci)\b|\beslint\b/.test(run)) return "lint";
  if (/^(pnpm|npm|yarn|bun)\s+(run\s+)?test$|\bvitest\b|\bjest\b/.test(run)) return "test";
  if (/^(pnpm|npm|yarn|bun)\s+(run\s+)?build$/.test(run)) return "build";
  return undefined;
}

function nodeCommands(
  pkg: PackageJson,
  pm: NodePackageManager,
  pmVersion: string | undefined,
  jobs: CiJob[],
  repo: RepoFiles,
): Partial<Record<CommandKind, Command>> {
  const fromCi = new Map<CommandKind, { run: string; source: string }>();
  for (const job of jobs) {
    for (const step of job.steps) {
      if (!step.run || step.workingDirectory) continue;
      const kind = classifyNodeRun(step.run);
      if (kind && !fromCi.has(kind))
        fromCi.set(kind, { run: step.run, source: `${step.file} (${step.name ?? step.run})` });
    }
  }
  const scripts = pkg.scripts ?? {};
  const out: Partial<Record<CommandKind, Command>> = {};

  const install = installCommand(pm, pmVersion, repo);
  const ciInstall = fromCi.get("install");
  if (ciInstall?.run.startsWith(pm)) {
    out.install = { run: ciInstall.run, source: ciInstall.source, confidence: "high" };
  } else {
    out.install = { run: install, source: `${pm} lockfile`, confidence: "medium" };
  }

  for (const [kind, names] of Object.entries(KIND_SCRIPTS) as [
    Exclude<CommandKind, "install">,
    string[],
  ][]) {
    const script = names.find((n) => scripts[n] !== undefined && !isPlaceholderScript(scripts[n]));
    const scriptCmd = script ? scriptCommand(pm, script) : undefined;
    const ci = fromCi.get(kind);
    if (ci) {
      const agrees = scriptCmd !== undefined && normalizeCmd(ci.run) === normalizeCmd(scriptCmd);
      const matchesScriptBody =
        script !== undefined && ci.run.replace(/^npx\s+/, "") === scripts[script];
      out[kind] = {
        run: ci.run,
        source:
          agrees || matchesScriptBody ? `${ci.source}, package.json scripts.${script}` : ci.source,
        confidence: agrees || matchesScriptBody ? "high" : "medium",
      };
    } else if (scriptCmd && script) {
      out[kind] = {
        run: scriptCmd,
        source: `package.json scripts.${script}`,
        confidence: "medium",
      };
    }
  }
  return out;
}

/** The script `npm init` writes, which only fails. */
export function isPlaceholderScript(body: string | undefined): boolean {
  return body !== undefined && /no test specified/.test(body) && /exit 1/.test(body);
}

function normalizeCmd(c: string): string {
  return c.replace(/\s+run\s+/, " ").trim();
}

function dedupe(signals: Signal[], key: (v: string) => string = (v) => v): Signal[] {
  const seen = new Set<string>();
  return signals.filter((s) => {
    const k = `${key(s.value)}|${s.source}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
