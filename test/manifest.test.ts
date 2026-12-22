// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { keepLocked } from "../src/init.js";
import {
  type Manifest,
  ManifestError,
  normalize,
  parseManifest,
  serializeManifest,
  validateManifest,
} from "../src/manifest.js";

function sample(): Manifest {
  return normalize({
    project: "demo",
    runtime: { node: { version: "22", source: ".nvmrc", confidence: "high" } },
    packageManager: {
      node: { name: "pnpm", version: "9.1.0", source: "package.json", confidence: "high" },
    },
    commands: {
      install: { run: "pnpm install --frozen-lockfile", confidence: "high" },
      test: { run: "pnpm test", source: "ci.yml", confidence: "medium" },
    },
    services: { postgres: { image: "postgres:16", ports: [5432] } },
    ports: [{ name: "web", container: 5173 }],
    workspaces: ["apps/web"],
  });
}

describe("berth.yaml", () => {
  it("round-trips through YAML unchanged", () => {
    const m = sample();
    assert.deepEqual(parseManifest(serializeManifest(m)), m);
  });

  it("starts with a header that explains the file", () => {
    assert.match(serializeManifest(sample()), /^# berth\.yaml: the environment berth builds/);
  });

  it("leaves empty sections out of the file", () => {
    const text = serializeManifest(normalize({ project: "bare" }));
    assert.doesNotMatch(text, /osPackages|services|workspaces|notes/);
    assert.match(text, /unresolved: \[\]/);
  });

  it("fills defaults for missing sections", () => {
    const m = parseManifest("version: 1\nproject: bare\n");
    assert.deepEqual(m.agents, { default: "claude", install: ["claude"] });
    assert.deepEqual(m.resources, { cpus: 2, memory: "4g" });
    assert.deepEqual(m.env, { required: [], fromHost: [] });
  });

  it("reports every problem at once, with its path", () => {
    const errors = validateManifest({
      version: 2,
      project: "Bad Name",
      workdir: "../outside",
      runtime: { node: { version: "latest", confidence: "sure" }, ruby: {} },
      packageManager: { node: { name: "npx", confidence: "high" } },
      commands: { test: { run: "", confidence: "high" }, deploy: { run: "x", confidence: "high" } },
      services: { db: { image: "" } },
      env: { required: ["NOT VALID"] },
      ports: [{ name: "x", container: 70000 }],
      agents: { default: "gpt" },
      resources: { cpus: 0, memory: "lots" },
      extra: true,
    });
    for (const path of [
      "version",
      "project",
      "workdir",
      "runtime.node.version",
      "runtime.node.confidence",
      "runtime.ruby",
      "packageManager.node.name",
      "commands.test.run",
      "commands.deploy",
      "services.db.image",
      "env.required[0]",
      "ports[0]",
      "agents.default",
      "resources.cpus",
      "resources.memory",
      "extra",
    ]) {
      assert.ok(
        errors.some((e) => e.startsWith(`${path}:`)),
        `expected an error for ${path}:\n${errors.join("\n")}`,
      );
    }
  });

  it("throws a ManifestError for invalid YAML", () => {
    assert.throws(() => parseManifest("version: [1"), ManifestError);
    assert.throws(() => parseManifest("- a list"), /expected a mapping/);
  });
});

describe("rescanning with --force", () => {
  it("keeps locked values, and the person's agents and resources", () => {
    const prev = sample();
    prev.commands.test = { run: "pnpm test:unit", confidence: "high", locked: true };
    prev.runtime.node = { version: "20", confidence: "high", locked: true };
    prev.agents = { default: "codex", install: ["codex", "claude"] };
    prev.resources = { cpus: 4, memory: "8g" };
    const next = sample();
    next.unresolved = [
      { field: "commands.test", reason: "x" },
      { field: "runtime.node.version", reason: "y" },
      { field: "ports", reason: "z" },
    ];
    const out = keepLocked(next, prev, false);
    assert.equal(out.commands.test?.run, "pnpm test:unit");
    assert.equal(out.runtime.node?.version, "20");
    assert.equal(out.commands.install?.run, "pnpm install --frozen-lockfile");
    assert.deepEqual(out.agents, prev.agents);
    assert.deepEqual(out.resources, prev.resources);
    assert.deepEqual(out.unresolved, [{ field: "ports", reason: "z" }]);
  });

  it("keeps passing the kept agent's credentials and the names a person added", () => {
    const prev = sample();
    prev.agents = { default: "codex", install: ["codex"] };
    prev.env.fromHost = ["OPENAI_API_KEY", "NPM_TOKEN"];
    const next = sample();
    next.env.fromHost = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"];
    assert.deepEqual(keepLocked(next, prev, false).env.fromHost, ["OPENAI_API_KEY", "NPM_TOKEN"]);
    // A newly chosen agent brings its own credentials; the other agent's are no longer passed.
    assert.deepEqual(keepLocked(next, prev, true).env.fromHost, [
      "ANTHROPIC_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "NPM_TOKEN",
    ]);
  });

  it("takes a newly chosen agent", () => {
    const prev = sample();
    prev.agents = { default: "codex", install: ["codex"] };
    const next = sample();
    assert.deepEqual(keepLocked(next, prev, true).agents, next.agents);
  });
});
