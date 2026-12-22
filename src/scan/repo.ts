// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { exec } from "../exec.js";

/** Directories the scanner never looks into, even when git tracks them. */
export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".claude",
  ".berth",
  "dist",
  "build",
  "out",
  "cdk.out",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".ruff_cache",
  ".tox",
]);

/** Files the scanner must never read, because they may hold secrets. */
export function isSecretFile(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  if (/^\.env($|\.)/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  return /\.(pem|key|p12|pfx)$/.test(name) || name === "id_rsa" || name === ".npmrc.local";
}

/** A read-only view of a repository's files, by path relative to its root (always with "/"). */
export interface RepoFiles {
  readonly root: string;
  readonly files: readonly string[];
  has(path: string): boolean;
  read(path: string): string | undefined;
}

export class DiskRepo implements RepoFiles {
  private readonly set: Set<string>;
  constructor(
    readonly root: string,
    readonly files: readonly string[],
  ) {
    this.set = new Set(files);
  }
  has(path: string): boolean {
    return this.set.has(path);
  }
  read(path: string): string | undefined {
    if (!this.set.has(path) || isSecretFile(path)) return undefined;
    try {
      return readFileSync(join(this.root, path), "utf8");
    } catch {
      return undefined;
    }
  }
}

/** In-memory repository, for tests. */
export class MemoryRepo implements RepoFiles {
  readonly files: readonly string[];
  constructor(
    private readonly contents: Record<string, string>,
    readonly root = "/repo",
  ) {
    this.files = Object.keys(contents).sort();
  }
  has(path: string): boolean {
    return path in this.contents;
  }
  read(path: string): string | undefined {
    return isSecretFile(path) ? undefined : this.contents[path];
  }
}

/** Lists a repo's files: tracked and untracked-but-not-ignored when it is a git repo, else a walk. */
export async function loadRepo(root: string): Promise<RepoFiles> {
  let files: string[] | undefined;
  if (existsSync(join(root, ".git"))) {
    const r = await exec("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
    });
    if (r.code === 0) files = r.stdout.split("\0").filter(Boolean);
  }
  files ??= walk(root);
  const kept = files.filter((f) => !f.split("/").some((part) => IGNORED_DIRS.has(part)));
  return new DiskRepo(root, [...new Set(kept)].sort());
}

function walk(root: string, dir = root, out: string[] = [], depth = 0): string[] {
  if (depth > 8) return out;
  for (const name of readdirSync(dir)) {
    if (IGNORED_DIRS.has(name)) continue;
    const full = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(root, full, out, depth + 1);
    else if (st.isFile()) out.push(relative(root, full).split(sep).join("/"));
  }
  return out;
}

/** Converts a workspace glob such as "apps/*", "packages/**" or "{apps,libs}/*" into a matcher for directories. */
export function globToRegExp(glob: string): RegExp {
  const clean = glob.replace(/^\.\//, "").replace(/\/$/, "");
  let re = "";
  let braces = 0;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i] as string;
    if (c === "*" && clean[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{" && clean.indexOf("}", i) > i) {
      re += "(?:";
      braces++;
    } else if (c === "}" && braces > 0) {
      re += ")";
      braces--;
    } else if (c === "," && braces > 0) re += "|";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** A view of one directory of a repository, with paths relative to that directory. */
export class SubRepo implements RepoFiles {
  readonly root: string;
  readonly files: readonly string[];
  constructor(
    private readonly base: RepoFiles,
    readonly prefix: string,
  ) {
    this.root = `${base.root}/${prefix}`;
    const p = `${prefix}/`;
    this.files = base.files.filter((f) => f.startsWith(p)).map((f) => f.slice(p.length));
  }
  has(path: string): boolean {
    return this.base.has(`${this.prefix}/${path}`);
  }
  read(path: string): string | undefined {
    return this.base.read(`${this.prefix}/${path}`);
  }
}

const PROJECT_MARKERS = ["package.json", "pyproject.toml", "requirements.txt", "setup.py"];

export function hasProjectAt(repo: RepoFiles, dir: string): boolean {
  return PROJECT_MARKERS.some((m) => repo.has(dir ? `${dir}/${m}` : m));
}

/** Directories up to two levels down that hold a project, skipping ones nested in another. */
export function projectDirs(repo: RepoFiles): string[] {
  const dirs = new Set<string>();
  for (const f of repo.files) {
    const parts = f.split("/");
    const name = parts.pop() ?? "";
    if (!PROJECT_MARKERS.includes(name) || parts.length === 0 || parts.length > 2) continue;
    dirs.add(parts.join("/"));
  }
  const sorted = [...dirs].sort();
  return sorted.filter((d) => !sorted.some((o) => o !== d && d.startsWith(`${o}/`)));
}
