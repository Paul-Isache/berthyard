// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Backend, LABEL } from "./backend.js";
import { execOk } from "./exec.js";
import {
  computeLock,
  LOCK_FILE,
  readBuildInput,
  serializeLock,
  writeArtifacts,
} from "./generate.js";
import {
  type AgentName,
  MANIFEST_FILE,
  type Manifest,
  ManifestError,
  parseManifest,
  serializeManifest,
  validateManifest,
} from "./manifest.js";
import { ensureImage, gitCommonDir, type Project, repoRoot, UserError } from "./project.js";
import { loadRepo } from "./scan/repo.js";
import { AGENT_ENV, scan } from "./scan/scan.js";
import type { Io } from "./tasks.js";

export interface InitOptions {
  cwd: string;
  force?: boolean;
  verify?: boolean;
  agent?: AgentName;
  workdir?: string;
  /** Seconds the test command may run during verification. */
  testTimeout?: number;
}

/** Exit codes for `berth init` verification. */
export const VERIFY = { ok: 0, testsFailed: 5, environmentBroken: 6 } as const;

export async function init(opts: InitOptions, backend: Backend, io: Io): Promise<number> {
  const root = await repoRoot(opts.cwd);
  const path = join(root, MANIFEST_FILE);
  let previous: Manifest | undefined;
  if (existsSync(path)) {
    if (!opts.force)
      throw new UserError(
        `${MANIFEST_FILE} already exists. Run \`berth init --force\` to rescan; values marked \`locked: true\` are kept.`,
      );
    previous = parseManifest(readFileSync(path, "utf8"));
  }

  const repo = await loadRepo(root);
  const scanOpts: Parameters<typeof scan>[1] & object = {};
  if (opts.agent) scanOpts.agent = opts.agent;
  const workdir = opts.workdir ?? previous?.workdir;
  if (workdir) scanOpts.workdir = workdir;
  const lockedPm = previous?.packageManager.node;
  if (lockedPm?.locked) scanOpts.nodePackageManager = lockedPm;
  if (previous) scanOpts.project = previous.project;
  const { manifest: scanned, buildInputs } = scan(repo, scanOpts);
  const manifest = previous ? keepLocked(scanned, previous, opts.agent !== undefined) : scanned;

  // Never write a berth.yaml that berth itself would refuse to read.
  const problems = validateManifest(manifest);
  if (problems.length > 0) throw new ManifestError(problems);
  writeFileSync(path, serializeManifest(manifest));
  const lock = computeLock(manifest, buildInputs, readBuildInput(root));
  writeFileSync(join(root, LOCK_FILE), serializeLock(lock));
  writeArtifacts(root, manifest, buildInputs);

  summarize(manifest, repo.files.length, io);
  io.out(
    `berth: wrote ${MANIFEST_FILE}, ${LOCK_FILE} and .berth/ (ignored by git). Review ${MANIFEST_FILE}, then commit it with ${LOCK_FILE}.`,
  );

  if (opts.verify === false) return 0;
  const docker = await backend.available();
  if (!docker.ok) {
    io.err(
      `berth: skipped verification: ${docker.detail}. Run \`berth init --force\` again once Docker is running.`,
    );
    return 0;
  }
  const project: Project = { root, gitCommonDir: await gitCommonDir(root), manifest, lock };
  return verify(project, backend, buildInputs, io, opts.testTimeout);
}

/** Builds the image and runs install and test in a throwaway task, so a wrong manifest shows up now. */
export async function verify(
  p: Project,
  backend: Backend,
  buildInputs: string[],
  io: Io,
  testTimeout = 1800,
): Promise<number> {
  const { image } = await ensureImage(p, backend, io.out, buildInputs);
  io.out(
    "berth: verifying: cloning the last commit, installing and running the test command in a container…",
  );
  const logPath = join(p.root, ".berth", "verify.log");
  writeFileSync(logPath, "");
  let noTests = false;
  const env: Record<string, string> = {
    BERTH_MODE: "verify",
    BERTH_BRANCH: "berth-verify",
    BERTH_BASE: await execOk("git", ["rev-parse", "HEAD"], { cwd: p.root }),
    BERTH_INSTALL: p.manifest.commands.install?.run ?? "true",
  };
  if (p.manifest.commands.test) env.BERTH_TEST = p.manifest.commands.test.run;
  if (p.manifest.workdir) env.BERTH_WORKDIR = p.manifest.workdir;
  env.BERTH_TEST_TIMEOUT = String(testTimeout);
  const r = await backend.run({
    name: `berth-${p.manifest.project}-verify-${process.pid}`,
    image,
    labels: { [LABEL.project]: `${p.manifest.project}-verify` },
    env,
    readOnlyMounts: { [p.gitCommonDir]: "/berth/host-git" },
    ports: [],
    cpus: p.manifest.resources.cpus,
    memory: p.manifest.resources.memory,
    foreground: true,
    onOutput: (chunk) => {
      writeFileSync(logPath, chunk, { flag: "a" });
      for (const line of chunk.split("\n")) {
        if (line.startsWith("berth: ")) io.out(line);
        if (line.includes("verified: no test command")) noTests = true;
      }
    },
  });
  if (r.code === 0) {
    io.out(
      noTests
        ? "berth: verified that the environment installs. There is no test command, so nothing else was checked."
        : "berth: verified. The environment installs and the tests pass.",
    );
    return VERIFY.ok;
  }
  if (r.code === 21) {
    io.err(
      `berth: the environment works, but the tests did not finish within ${testTimeout}s. A test may leave something open (a server or a timer). Details: .berth/verify.log`,
    );
    return VERIFY.testsFailed;
  }
  if (r.code === 20) {
    io.err(
      "berth: the environment works, but some tests failed. That may be true on this commit already, or the tests may need services berth does not start yet. Details: .berth/verify.log",
    );
    return VERIFY.testsFailed;
  }
  const why = r.code === 10 ? "the install command failed" : `setup failed (exit ${r.code})`;
  const pm = p.manifest.packageManager.node;
  if (r.code === 10 && pm?.confidence === "low") {
    io.err(
      `berth: the repo has more than one kind of lockfile and berth picked ${pm.name}. If another one is current, set packageManager.node.name and commands.install in ${MANIFEST_FILE}, mark them \`locked: true\`, and run \`berth init --force\`.`,
    );
  }
  io.err(
    `berth: the environment is broken: ${why}. Fix ${MANIFEST_FILE} and run \`berth init --force\`. Details: .berth/verify.log`,
  );
  return VERIFY.environmentBroken;
}

/** On a rescan, keeps values a person locked, and their choice of agents and resources. */
export function keepLocked(next: Manifest, prev: Manifest, agentGiven: boolean): Manifest {
  const out: Manifest = structuredClone(next);
  for (const k of ["node", "python"] as const) {
    if (prev.runtime[k]?.locked) out.runtime[k] = prev.runtime[k];
  }
  for (const k of ["node", "python"] as const) {
    const pm = prev.packageManager[k];
    if (pm?.locked) (out.packageManager as Record<string, unknown>)[k] = pm;
  }
  for (const [kind, cmd] of Object.entries(prev.commands)) {
    if (cmd?.locked) (out.commands as Record<string, unknown>)[kind] = cmd;
  }
  if (!agentGiven) out.agents = prev.agents;
  // The scan only knows the default agent's credentials: keep the kept agents' ones, and any name
  // a person added, instead of quietly no longer passing them to tasks.
  const agentKeys = new Set(Object.values(AGENT_ENV).flat());
  out.env.fromHost = agentGiven
    ? [...new Set([...next.env.fromHost, ...prev.env.fromHost.filter((k) => !agentKeys.has(k))])]
    : prev.env.fromHost;
  out.resources = prev.resources;
  out.unresolved = out.unresolved.filter((u) => {
    const [a, b] = u.field.split(".");
    if (a === "commands" && b) return !prev.commands[b as keyof Manifest["commands"]]?.locked;
    if ((a === "runtime" || a === "packageManager") && b) {
      const v = (prev[a] as Record<string, { locked?: boolean } | undefined>)[b];
      return !v?.locked;
    }
    return true;
  });
  return out;
}

function summarize(m: Manifest, fileCount: number, io: Io): void {
  io.out(`berth: scanned ${m.project} (${fileCount.toLocaleString("en")} files)`);
  const rows: [string, string, string][] = [];
  if (m.workdir) rows.push(["workdir", m.workdir, "high"]);
  for (const [k, r] of Object.entries(m.runtime)) rows.push([k, r.version, r.confidence]);
  for (const [eco, pm] of Object.entries(m.packageManager)) {
    rows.push([
      `${eco} packages`,
      `${pm.name}${pm.version ? ` ${pm.version}` : ""}`,
      pm.confidence,
    ]);
  }
  for (const [k, c] of Object.entries(m.commands)) rows.push([k, c.run, c.confidence]);
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [k, v, c] of rows)
    io.out(`  ${k.padEnd(w)}  ${v}${c === "high" ? "" : `  (${c} confidence)`}`);
  const extra: string[] = [];
  if (m.workspaces.length > 0) extra.push(`${m.workspaces.length} workspaces`);
  const services = Object.keys(m.services);
  if (services.length > 0) extra.push(`services: ${services.join(", ")} (not started yet)`);
  if (m.ports.length > 0) extra.push(`ports: ${m.ports.map((p) => p.container).join(", ")}`);
  if (extra.length > 0) io.out(`  ${extra.join(" · ")}`);
  for (const n of m.notes) io.out(`  note: ${n}`);
  for (const u of m.unresolved) io.err(`  unresolved: ${u.field}: ${u.reason}`);
}
