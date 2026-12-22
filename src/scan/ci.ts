// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { parse } from "yaml";
import type { RepoFiles } from "./repo.js";

/** One step of a CI job, with the environment it runs in already merged. */
export interface CiStep {
  file: string;
  job: string;
  name?: string;
  uses?: string;
  with: Record<string, string>;
  run?: string;
  workingDirectory?: string;
  env: Record<string, string>;
}

export interface CiService {
  file: string;
  job: string;
  name: string;
  image: string;
  ports: number[];
  env: Record<string, string>;
}

export interface CiJob {
  file: string;
  name: string;
  env: Record<string, string>;
  matrix: Record<string, string[]>;
  services: CiService[];
  steps: CiStep[];
}

const SKIP_WORKFLOW = /(deploy|release|publish|pages|stale|label|codeql|dependabot|renovate)/i;

/** Reads GitHub Actions workflows, skipping ones that deploy or release. */
export function readGithubJobs(repo: RepoFiles): CiJob[] {
  const jobs: CiJob[] = [];
  for (const file of repo.files) {
    if (!/^\.github\/workflows\/[^/]+\.ya?ml$/.test(file)) continue;
    let doc: unknown;
    try {
      doc = parse(repo.read(file) ?? "");
    } catch {
      continue;
    }
    if (!isObj(doc) || !isObj(doc.jobs)) continue;
    const name = typeof doc.name === "string" ? doc.name : file;
    if (SKIP_WORKFLOW.test(name) || SKIP_WORKFLOW.test(file.split("/").pop() ?? "")) continue;
    const wfEnv = strMap(doc.env);
    for (const [jobId, job] of Object.entries(doc.jobs)) {
      if (!isObj(job)) continue;
      const jobEnv = { ...wfEnv, ...strMap(job.env) };
      const matrix: Record<string, string[]> = {};
      if (isObj(job.strategy) && isObj(job.strategy.matrix)) {
        for (const [k, v] of Object.entries(job.strategy.matrix)) {
          if (Array.isArray(v)) matrix[k] = v.map(String);
        }
      }
      const services: CiService[] = [];
      if (isObj(job.services)) {
        for (const [svcName, svc] of Object.entries(job.services)) {
          const image = typeof svc === "string" ? svc : isObj(svc) ? svc.image : undefined;
          if (typeof image !== "string") continue;
          const ports =
            isObj(svc) && Array.isArray(svc.ports) ? svc.ports.flatMap(containerPort) : [];
          services.push({
            file,
            job: jobId,
            name: svcName,
            image,
            ports,
            env: isObj(svc) ? strMap(svc.env) : {},
          });
        }
      }
      const steps: CiStep[] = [];
      if (Array.isArray(job.steps)) {
        for (const s of job.steps) {
          if (!isObj(s)) continue;
          const step: CiStep = {
            file,
            job: jobId,
            with: strMap(s.with),
            env: { ...jobEnv, ...strMap(s.env) },
          };
          if (typeof s.name === "string") step.name = s.name;
          if (typeof s.uses === "string") step.uses = s.uses;
          if (typeof s.run === "string") step.run = s.run.trim();
          if (typeof s["working-directory"] === "string")
            step.workingDirectory = s["working-directory"];
          steps.push(step);
        }
      }
      jobs.push({ file, name: jobId, env: jobEnv, matrix, services, steps });
    }
  }
  return jobs;
}

/**
 * Resolves `${{ env.X }}` and `${{ matrix.x }}` in a value. A matrix resolves to its highest entry.
 * Returns undefined when something is left that cannot be resolved here.
 */
export function resolveExpr(
  value: string,
  env: Record<string, string>,
  matrix: Record<string, string[]> = {},
): string | undefined {
  const out = value.replace(
    /\$\{\{\s*(env|matrix)\.([A-Za-z0-9_-]+)\s*\}\}/g,
    (whole, scope: string, key: string) => {
      if (scope === "env") return env[key] ?? whole;
      const options = matrix[key];
      if (!options || options.length === 0) return whole;
      return [...options].sort(compareVersions).at(-1) ?? whole;
    },
  );
  return out.includes("${{") ? undefined : out.trim();
}

export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** "8000:8000" or "5432" → the container-side port. */
function containerPort(p: unknown): number[] {
  const s = String(p);
  const last = s.split(":").pop()?.split("/")[0];
  const n = Number.parseInt(last ?? "", 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? [n] : [];
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function strMap(v: unknown): Record<string, string> {
  if (!isObj(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "string" || typeof x === "number" || typeof x === "boolean")
      out[k] = String(x);
  }
  return out;
}
