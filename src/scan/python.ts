// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { parse as parseToml } from "smol-toml";
import type {
  Command,
  CommandKind,
  PackageManager,
  PythonPackageManager,
  Runtime,
} from "../manifest.js";
import { type CiJob, resolveExpr } from "./ci.js";
import type { RepoFiles } from "./repo.js";
import { decide, pythonMinorOf, type Signal } from "./signals.js";

export interface PythonFindings {
  runtime: Runtime;
  packageManager: PackageManager<PythonPackageManager>;
  commands: Partial<Record<CommandKind, Command>>;
  buildInputs: string[];
  osPackages: string[];
  notes: string[];
  unresolved: { field: string; reason: string }[];
}

interface Pyproject {
  project?: {
    "requires-python"?: string;
    dependencies?: string[];
    "optional-dependencies"?: Record<string, string[]>;
  };
  "dependency-groups"?: Record<string, unknown[]>;
  tool?: {
    poetry?: {
      dependencies?: Record<string, unknown>;
      group?: Record<string, { dependencies?: Record<string, unknown> }>;
      "dev-dependencies"?: Record<string, unknown>;
    };
    uv?: unknown;
    pytest?: unknown;
    ruff?: unknown;
    mypy?: unknown;
  };
}

export function detectPython(repo: RepoFiles, jobs: CiJob[]): PythonFindings | undefined {
  const requirements = repo.files.filter((f) => /^requirements[^/]*\.txt$/.test(f));
  const hasPyproject = repo.has("pyproject.toml");
  if (!hasPyproject && requirements.length === 0 && !repo.has("setup.py") && !repo.has("Pipfile"))
    return undefined;

  const notes: string[] = [];
  const unresolved: PythonFindings["unresolved"] = [];
  let py: Pyproject = {};
  if (hasPyproject) {
    try {
      py = parseToml(repo.read("pyproject.toml") ?? "") as Pyproject;
    } catch (e) {
      unresolved.push({
        field: "pyproject.toml",
        reason: `could not parse it: ${(e as Error).message}`,
      });
    }
  }

  // Package manager.
  let pm: PythonPackageManager = "pip";
  let pmSource = requirements[0] ?? (repo.has("setup.py") ? "setup.py" : "pyproject.toml");
  let pmConfidence: "high" | "medium" | "low" = "medium";
  if (repo.has("uv.lock")) {
    pm = "uv";
    pmSource = "uv.lock";
    pmConfidence = "high";
  } else if (repo.has("poetry.lock") || py.tool?.poetry) {
    pm = "poetry";
    pmSource = repo.has("poetry.lock") ? "poetry.lock" : "pyproject.toml [tool.poetry]";
    pmConfidence = repo.has("poetry.lock") ? "high" : "medium";
  } else if (repo.has("Pipfile")) {
    unresolved.push({
      field: "packageManager.python",
      reason: "Pipfile (pipenv) is not supported yet; using pip",
    });
    pmConfidence = "low";
  }

  // Version.
  const signals: Signal[] = [];
  const pv = repo.read(".python-version")?.trim().split("\n")[0];
  if (pv) signals.push({ value: pv, source: ".python-version" });
  const tv = repo.read(".tool-versions")?.match(/^python\s+(\S+)/m)?.[1];
  if (tv) signals.push({ value: tv, source: ".tool-versions" });
  for (const job of jobs) {
    for (const step of job.steps) {
      if (!step.uses?.startsWith("actions/setup-python@")) continue;
      const raw = step.with["python-version"];
      const v = raw ? resolveExpr(raw, step.env, job.matrix) : undefined;
      if (v && /\d/.test(v)) signals.push({ value: v, source: step.file });
    }
  }
  const requires =
    py.project?.["requires-python"] ?? stringOf(py.tool?.poetry?.dependencies?.python);
  if (requires) signals.push({ value: requires, source: "pyproject.toml requires-python" });
  const decided = decide(
    signals.filter((s) => pythonMinorOf(s.value)),
    (v) => pythonMinorOf(v) ?? v,
  );
  const runtime: Runtime = {
    version: (decided && pythonMinorOf(decided.value)) ?? "3.12",
    source: decided?.source ?? "default",
    confidence: decided?.confidence ?? "low",
  };
  if (decided?.conflict) notes.push(`Python version: ${decided.conflict}.`);
  if (!decided)
    unresolved.push({
      field: "runtime.python.version",
      reason: "no .python-version, requires-python or CI python-version; assumed 3.12",
    });

  // Dependency names, to find test and lint tools.
  const deps = new Set<string>();
  const addReq = (spec: unknown) => {
    if (typeof spec !== "string") return;
    const name = spec.trim().match(/^([A-Za-z0-9_.-]+)/)?.[1];
    if (name) deps.add(name.toLowerCase().replace(/_/g, "-"));
  };
  for (const d of py.project?.dependencies ?? []) addReq(d);
  for (const list of Object.values(py.project?.["optional-dependencies"] ?? {}))
    for (const d of list) addReq(d);
  for (const list of Object.values(py["dependency-groups"] ?? {})) for (const d of list) addReq(d);
  for (const name of Object.keys(py.tool?.poetry?.dependencies ?? {})) addReq(name);
  for (const name of Object.keys(py.tool?.poetry?.["dev-dependencies"] ?? {})) addReq(name);
  for (const g of Object.values(py.tool?.poetry?.group ?? {}))
    for (const name of Object.keys(g.dependencies ?? {})) addReq(name);
  for (const req of requirements) {
    for (const line of (repo.read(req) ?? "").split("\n")) {
      if (!line.trim().startsWith("#") && !line.trim().startsWith("-")) addReq(line);
    }
  }

  const runPrefix = pm === "uv" ? "uv run " : pm === "poetry" ? "poetry run " : "python -m ";
  const commands: Partial<Record<CommandKind, Command>> = {};
  const installSrc = pmSource;
  if (pm === "uv")
    commands.install = { run: "uv sync --frozen", source: installSrc, confidence: pmConfidence };
  else if (pm === "poetry")
    commands.install = {
      run: "poetry install --no-interaction",
      source: installSrc,
      confidence: pmConfidence,
    };
  else {
    const parts = requirements.length > 0 ? requirements.map((r) => `-r ${r}`).join(" ") : "-e .";
    commands.install = {
      run: `python -m pip install ${parts}`,
      source: installSrc,
      confidence: "medium",
    };
  }

  const hasTests = repo.files.some(
    (f) => /(^|\/)(test_[^/]+|[^/]+_test)\.py$/.test(f) || f.endsWith("conftest.py"),
  );
  // A step that runs pytest here, not one that installs it, runs it elsewhere or needs a CI matrix.
  const ciRun = (re: RegExp) => {
    for (const job of jobs)
      for (const s of job.steps)
        if (s.run && !s.workingDirectory && !/\n|\$\{\{/.test(s.run) && re.test(s.run)) return s;
    return undefined;
  };
  const ciTest = ciRun(PYTEST_RUN);
  if (ciTest?.run)
    commands.test = {
      run: ciTest.run,
      source: `${ciTest.file} (${ciTest.name ?? ciTest.run})`,
      confidence: "high",
    };
  else if (deps.has("pytest") || py.tool?.pytest !== undefined) {
    commands.test = {
      run: `${runPrefix}pytest`,
      source: "pytest in dependencies",
      confidence: hasTests ? "high" : "medium",
    };
  } else if (hasTests) {
    unresolved.push({
      field: "commands.test",
      reason: "test files found but pytest is not a dependency",
    });
  } else {
    unresolved.push({
      field: "commands.test",
      reason: "no pytest dependency and no test files found",
    });
  }
  if (deps.has("ruff") || py.tool?.ruff !== undefined) {
    commands.lint = {
      run: `${pm === "pip" ? "" : runPrefix}ruff check .`,
      source: "ruff in pyproject.toml",
      confidence: "medium",
    };
  }
  if (deps.has("mypy") || py.tool?.mypy !== undefined) {
    commands.typecheck = {
      run: `${runPrefix}mypy .`,
      source: "mypy in pyproject.toml",
      confidence: "medium",
    };
  }

  const buildInputs = [
    "pyproject.toml",
    "uv.lock",
    "poetry.lock",
    "setup.cfg",
    ...requirements,
  ].filter((f) => repo.has(f));
  // pip without a requirements file installs the project itself, which needs its source: no warm layer then.
  const osPackages: string[] = [];
  if ([...deps].some((d) => NATIVE_BUILD.has(d))) {
    osPackages.push("build-essential");
    notes.push("A Python dependency may compile native code, so build-essential is installed.");
  }
  if (deps.has("psycopg2")) osPackages.push("libpq-dev");

  return {
    runtime,
    packageManager: { name: pm, source: pmSource, confidence: pmConfidence },
    commands,
    buildInputs,
    osPackages,
    notes,
    unresolved,
  };
}

const PYTEST_RUN =
  /^(?:(?:uv|poetry|pdm|hatch|pipenv)\s+run\s+)?(?:python3?\s+-m\s+)?(?:coverage\s+run\s+-m\s+)?pytest\b/;

const NATIVE_BUILD = new Set(["psycopg2", "mysqlclient", "uwsgi", "pycairo", "python-ldap"]);

function stringOf(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
