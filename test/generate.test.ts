// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { parseLabels } from "../src/backend.js";
import {
  agentNotes,
  computeLock,
  dockerfile,
  hostCaCert,
  imageName,
  nodeImage,
  parseLock,
  pythonImage,
  START_SCRIPT,
  serializeLock,
  WRAP_SCRIPT,
  warmCommand,
  writeArtifacts,
} from "../src/generate.js";
import { type Manifest, normalize } from "../src/manifest.js";
import { branchName, checkTaskName, containerName } from "../src/tasks.js";

function node(over: Partial<Manifest> = {}): Manifest {
  return normalize({
    project: "demo",
    runtime: { node: { version: "22", confidence: "high" } },
    packageManager: { node: { name: "pnpm", version: "9.15.0", confidence: "high" } },
    commands: { install: { run: "pnpm install --frozen-lockfile", confidence: "high" } },
    ...over,
  });
}

describe("Dockerfile", () => {
  it("builds a Node project on Debian with its package manager and the agent", () => {
    const d = dockerfile(node());
    assert.match(d, /^# syntax=docker\/dockerfile:1\n/);
    assert.match(d, /^FROM debian:bookworm-slim$/m);
    assert.match(d, /^COPY --from=node:22-bookworm-slim \/usr\/local\/ \/usr\/local\/$/m);
    assert.match(d, /npm install --global --no-fund --no-audit pnpm@9\.15\.0$/m);
    assert.match(d, /--prefix \/opt\/berth\/node .*@anthropic-ai\/claude-code/);
    assert.match(d, /berth-wrap-agents @anthropic-ai\/claude-code/);
    assert.match(d, /RUN \(pnpm fetch\) \|\| echo/);
    assert.match(d, /USER agent/);
    assert.match(d, /ENTRYPOINT \["\/usr\/local\/bin\/berth-start"\]/);
    assert.doesNotMatch(d, /\n\n\n/);
  });

  it("orders layers from least to most often changed", () => {
    const d = dockerfile(node());
    const at = (s: string) => d.indexOf(s);
    assert.ok(at("apt-get install") < at("COPY --from=node"));
    assert.ok(at("COPY --from=node") < at("claude-code"));
    assert.ok(at("claude-code") < at("COPY --chown=agent:agent deps/"));
  });

  it("uses a Python base image and a venv for a Python project", () => {
    const d = dockerfile(
      normalize({
        project: "py",
        runtime: { python: { version: "3.12", confidence: "high" } },
        packageManager: { python: { name: "uv", confidence: "high" } },
        commands: { install: { run: "uv sync --frozen", confidence: "high" } },
      }),
    );
    assert.match(d, /^FROM python:3\.12-slim-bookworm$/m);
    assert.match(d, /pip install --no-cache-dir uv/);
    assert.match(d, /UV_PROJECT_ENVIRONMENT=\/opt\/berth\/venv/);
    assert.match(d, /uv sync --frozen --no-install-project/);
    assert.doesNotMatch(d, /COPY --from=node:\S+ \/usr\/local\/ \/usr\/local\//);
  });

  it("warms the cache in the project's directory", () => {
    assert.match(dockerfile(node({ workdir: "server" })), /^WORKDIR \/opt\/berth\/deps\/server$/m);
  });

  it("replaces the Node image's dangling Yarn link when the project uses Yarn", () => {
    const d = dockerfile(node({ packageManager: { node: { name: "yarn", confidence: "high" } } }));
    assert.match(
      d,
      /RUN rm -f \/usr\/local\/bin\/yarn \/usr\/local\/bin\/yarnpkg && npm install --global/,
    );
  });

  it("never leaves an empty line inside a RUN continuation", () => {
    for (const d of [dockerfile(node()), dockerfile(node(), { caCert: "/x" })]) {
      assert.doesNotMatch(d, /\\\n\s*\n/);
    }
  });

  it("installs only the chosen agents", () => {
    const d = dockerfile(node({ agents: { default: "codex", install: ["codex"] } }));
    assert.match(d, /@openai\/codex/);
    assert.doesNotMatch(d, /claude-code/);
    assert.doesNotMatch(
      dockerfile(node({ agents: { default: "shell", install: ["shell"] } })),
      /berth-wrap-agents @/,
    );
  });

  it("trusts an extra certificate authority only when the host has one", () => {
    const d = dockerfile(node(), { caCert: "/tmp/ca.pem" });
    assert.match(d, /COPY extra-ca\.crt \/usr\/local\/share\/ca-certificates\/berth-extra\.crt/);
    assert.match(d, /update-ca-certificates/);
    assert.match(d, /NODE_EXTRA_CA_CERTS=\/etc\/ssl\/certs\/ca-certificates\.crt/);
    assert.doesNotMatch(dockerfile(node()), /extra-ca|update-ca-certificates/);
  });

  it("maps Node and Python versions to images that exist", () => {
    assert.equal(nodeImage("22"), "node:22-bookworm-slim");
    assert.equal(nodeImage("20.11.1"), "node:20.11.1-bookworm-slim");
    assert.equal(nodeImage("16"), "node:16-bullseye-slim");
    assert.equal(nodeImage("12"), "node:12-buster-slim");
    assert.equal(nodeImage("6"), "node:6-slim");
    assert.equal(pythonImage("3.12"), "python:3.12-slim-bookworm");
    assert.equal(pythonImage("3.7"), "python:3.7-slim-bullseye");
  });

  it("warm commands never fail the build", () => {
    for (const pm of ["npm", "pnpm", "yarn", "bun"] as const) {
      const m = node({ packageManager: { node: { name: pm, confidence: "high" } } });
      assert.match(warmCommand(m), /\|\| echo "berth: warming/);
    }
    assert.equal(warmCommand(normalize({ project: "x" })), 'echo "berth: no dependencies to warm"');
  });
});

describe("scripts in the image", () => {
  it("berth-start is valid bash", () => {
    const r = spawnSync("bash", ["-n"], { input: START_SCRIPT, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("berth-wrap-agents is valid sh", () => {
    const r = spawnSync("sh", ["-n"], { input: WRAP_SCRIPT, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  });

  it("berth-start clones read-only, installs in the project directory, and runs the agent in tmux", () => {
    assert.match(START_SCRIPT, /git clone --quiet --no-checkout \/berth\/host-git \/workspace/);
    assert.match(START_SCRIPT, /git remote remove origin/);
    assert.match(START_SCRIPT, /PROJECT_DIR="\/workspace\/\$\{BERTH_WORKDIR:-\.\}"/);
    assert.match(START_SCRIPT, /tmux new-session -d -s agent/);
    assert.match(START_SCRIPT, /claude --dangerously-skip-permissions/);
    assert.match(START_SCRIPT, /timeout --kill-after=10 "\$\{BERTH_TEST_TIMEOUT:-1800\}"/);
  });

  it("tells the agent the rules and the commands", () => {
    const notes = agentNotes(node({ workdir: "app", services: { redis: { image: "redis:7" } } }));
    assert.match(notes, /Never push/);
    assert.match(notes, /install: `pnpm install --frozen-lockfile`/);
    assert.match(notes, /run them in \/workspace\/app/);
    assert.match(notes, /redis, but they are not running/);
  });
});

describe("berth.lock", () => {
  const files: Record<string, string> = { "pnpm-lock.yaml": "a", "package.json": "{}" };
  const read = (p: string) => (p in files ? Buffer.from(files[p] as string) : undefined);

  it("is stable and parses back", () => {
    const a = computeLock(node(), ["pnpm-lock.yaml", "package.json"], read);
    const b = computeLock(node(), ["package.json", "pnpm-lock.yaml"], read);
    assert.equal(a.imageTag, b.imageTag);
    assert.match(a.imageTag, /^[0-9a-f]{12}$/);
    assert.deepEqual(parseLock(serializeLock(a)), a);
    assert.equal(imageName(node(), a), `berth/demo:${a.imageTag}`);
  });

  it("changes when a lockfile or berth.yaml changes, not when notes do", () => {
    const base = computeLock(node(), ["pnpm-lock.yaml"], read).imageTag;
    const otherLock = computeLock(node(), ["pnpm-lock.yaml"], () => Buffer.from("b")).imageTag;
    const otherManifest = computeLock(
      node({ osPackages: ["jq"] }),
      ["pnpm-lock.yaml"],
      read,
    ).imageTag;
    const moreNotes = computeLock(node({ notes: ["hello"] }), ["pnpm-lock.yaml"], read).imageTag;
    assert.notEqual(base, otherLock);
    assert.notEqual(base, otherManifest);
    assert.equal(base, moreNotes);
  });

  it("rejects text that is not a lock", () => {
    assert.equal(parseLock("nope"), undefined);
    assert.equal(parseLock("{"), undefined);
  });
});

describe("writeArtifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "berth-gen-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("writes the Dockerfile and a context holding manifests only", () => {
    mkdirSync(join(root, "apps/web"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}");
    writeFileSync(join(root, "apps/web/package.json"), "{}");
    writeFileSync(join(root, "secret.ts"), "source code");
    const ca = join(root, "ca.pem");
    writeFileSync(ca, "-----BEGIN CERTIFICATE-----\n");
    const { dockerfile: df, context } = writeArtifacts(
      root,
      node(),
      ["package.json", "apps/web/package.json"],
      {
        caCert: ca,
      },
    );
    assert.ok(existsSync(df));
    assert.ok(existsSync(join(context, "deps/apps/web/package.json")));
    assert.ok(!existsSync(join(context, "deps/secret.ts")));
    assert.ok(statSync(join(context, "berth-start")).mode & 0o100);
    assert.ok(existsSync(join(context, "home/.claude/CLAUDE.md")));
    assert.ok(existsSync(join(context, "home/.codex/AGENTS.md")));
    assert.deepEqual(
      JSON.parse(readFileSync(join(context, "home/.claude.json"), "utf8")).hasCompletedOnboarding,
      true,
    );
    assert.ok(existsSync(join(context, "extra-ca.crt")));
    assert.equal(
      readFileSync(join(root, ".berth/.gitignore"), "utf8").trim().split("\n").pop(),
      "*",
    );
  });

  it("finds the host's extra CA from BERTH_CA_CERT, then NODE_EXTRA_CA_CERTS", () => {
    const ca = join(root, "ca.pem");
    assert.equal(hostCaCert({ BERTH_CA_CERT: ca, NODE_EXTRA_CA_CERTS: "/nope" }), ca);
    assert.equal(hostCaCert({ NODE_EXTRA_CA_CERTS: ca }), ca);
    assert.equal(hostCaCert({ NODE_EXTRA_CA_CERTS: "/does/not/exist" }), undefined);
    assert.equal(hostCaCert({}), undefined);
  });
});

describe("task names", () => {
  it("accepts simple names and maps them to a container and a branch", () => {
    assert.equal(checkTaskName("fix-login"), "fix-login");
    assert.equal(containerName("scout", "fix-login"), "berth-scout-fix-login");
    assert.equal(branchName("fix-login"), "agent/fix-login");
  });

  it("rejects names that could break git or Docker", () => {
    for (const bad of [undefined, "", "Fix", "-x", "a/b", "a b", "x".repeat(64), "../x"]) {
      assert.throws(() => checkTaskName(bad), bad);
    }
  });

  it("parses Docker's label list", () => {
    assert.deepEqual(parseLabels("berth.task=a,berth.repo=/x/y,empty="), {
      "berth.task": "a",
      "berth.repo": "/x/y",
      empty: "",
    });
  });
});
