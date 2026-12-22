// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { Backend } from "./backend.js";
import { exec, execOk } from "./exec.js";
import {
  computeLock,
  imageName,
  LOCK_FILE,
  type Lock,
  parseLock,
  readBuildInput,
  serializeLock,
  writeArtifacts,
} from "./generate.js";
import { MANIFEST_FILE, type Manifest, parseManifest } from "./manifest.js";
import { loadRepo } from "./scan/repo.js";
import { scan } from "./scan/scan.js";

export interface Project {
  root: string;
  /** The git directory shared by all worktrees; mounted read-only into tasks. */
  gitCommonDir: string;
  manifest: Manifest;
  lock: Lock | undefined;
}

export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd });
  if (r.code !== 0) throw new UserError(`${cwd} is not inside a git repository.`);
  return r.stdout.trim();
}

export async function gitCommonDir(root: string): Promise<string> {
  const dir = await execOk("git", ["rev-parse", "--git-common-dir"], { cwd: root });
  return isAbsolute(dir) ? dir : resolve(root, dir);
}

export async function loadProject(cwd: string): Promise<Project> {
  const root = await repoRoot(cwd);
  const path = join(root, MANIFEST_FILE);
  if (!existsSync(path))
    throw new UserError(`No ${MANIFEST_FILE} in ${root}. Run \`berth init\` first.`);
  const manifest = parseManifest(readFileSync(path, "utf8"));
  const lockPath = join(root, LOCK_FILE);
  const lock = existsSync(lockPath) ? parseLock(readFileSync(lockPath, "utf8")) : undefined;
  return { root, gitCommonDir: await gitCommonDir(root), manifest, lock };
}

/**
 * Makes sure the task image for the current berth.yaml and lockfiles exists, building it if not.
 * Rewrites berth.lock when the inputs changed since it was written.
 */
export async function ensureImage(
  p: Project,
  backend: Backend,
  log: (line: string) => void,
  buildInputs?: string[],
): Promise<{ image: string; built: boolean; lock: Lock }> {
  const inputs = buildInputs ?? (await lockedInputs(p));
  const lock = computeLock(p.manifest, inputs, readBuildInput(p.root));
  if (!p.lock || p.lock.imageTag !== lock.imageTag) {
    writeFileSync(join(p.root, LOCK_FILE), serializeLock(lock));
    if (p.lock)
      log(
        `berth: dependencies or berth.yaml changed; updated ${LOCK_FILE} (image ${lock.imageTag}).`,
      );
    p.lock = lock;
  }
  const image = imageName(p.manifest, lock);
  if (await backend.imageExists(image)) return { image, built: false, lock };
  const { dockerfile, context } = writeArtifacts(p.root, p.manifest, inputs);
  log(
    `berth: building ${image}. The first build downloads the runtimes and fills the package cache; later tasks reuse it.`,
  );
  const buildLog = join(p.root, ".berth", "build.log");
  writeFileSync(buildLog, "");
  let lastStep = "";
  await backend.build({
    image,
    dockerfile,
    context,
    onOutput: (chunk) => {
      writeFileSync(buildLog, chunk, { flag: "a" });
      for (const line of chunk.split("\n")) {
        const m = line.match(/^#\d+ \[(?:\S+ )?(\d+\/\d+)\] (.+)$/);
        if (m && m[1] !== lastStep) {
          lastStep = m[1] ?? "";
          log(`  [${m[1]}] ${truncate(m[2] ?? "", 90)}`);
        }
      }
    },
  });
  log(`berth: built ${image}. Full log: .berth/build.log`);
  return { image, built: true, lock };
}

/**
 * The dependency files the image is built from: the ones berth.lock lists, or, when berth.lock is
 * missing, the ones a scan finds. Without them the image would be built with an empty package cache.
 */
async function lockedInputs(p: Project): Promise<string[]> {
  if (p.lock?.inputs) return Object.keys(p.lock.inputs).filter((f) => f !== MANIFEST_FILE);
  const opts: Parameters<typeof scan>[1] & object = { project: p.manifest.project };
  if (p.manifest.workdir) opts.workdir = p.manifest.workdir;
  if (p.manifest.packageManager.node) opts.nodePackageManager = p.manifest.packageManager.node;
  return scan(await loadRepo(p.root), opts).buildInputs;
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}
