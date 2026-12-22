// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { COMMANDS } from "../src/commands.js";
import { repoRoot } from "./helpers.js";

const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");
const pkg = JSON.parse(read("package.json")) as {
  license: string;
  version: string;
  bin: Record<string, string>;
  files: string[];
};

describe("license", () => {
  it("is AGPL-3.0-only in package.json", () => {
    assert.equal(pkg.license, "AGPL-3.0-only");
  });

  it("ships the full AGPL-3.0 text", () => {
    const text = read("LICENSE");
    assert.match(text, /^GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007/);
    assert.ok(
      text.includes("13. Remote Network Interaction; Use with the GNU General Public License."),
    );
    assert.ok(text.length > 30_000);
  });

  it("puts an SPDX header on every source and test file", () => {
    for (const dir of ["src", "test"]) {
      for (const f of readdirSync(join(repoRoot, dir)).filter((n) => n.endsWith(".ts"))) {
        assert.match(
          read(join(dir, f)),
          /^(#!.*\n)?\/\/ SPDX-License-Identifier: AGPL-3\.0-only\n/,
          f,
        );
      }
    }
  });
});

describe("docs", () => {
  const plan = read("docs/plan.md");

  it("documents every CLI command in the plan's command table", () => {
    for (const cmd of COMMANDS) {
      assert.ok(
        plan.includes(`| \`berth ${cmd.name}`),
        `berth ${cmd.name} missing from docs/plan.md`,
      );
    }
  });

  it("has no commands in the plan that the CLI does not know", () => {
    const listed = [...plan.matchAll(/^\| `berth ([a-z]+)/gm)].map((m) => m[1]);
    assert.ok(listed.length > 0);
    for (const name of listed)
      assert.ok(
        COMMANDS.some((c) => c.name === name),
        name,
      );
  });

  it("links the README to the plan, license and logo", () => {
    const readme = read("README.md");
    assert.ok(readme.includes("docs/plan.md"));
    assert.ok(readme.includes("LICENSE"));
    assert.ok(readme.includes("assets/logo/lockup-light.svg"));
    assert.ok(readme.includes("assets/logo/lockup-dark.svg"));
  });
});

describe("logo", () => {
  for (const f of [
    "mark.svg",
    "mark-on-dark.svg",
    "mark-mono.svg",
    "lockup-light.svg",
    "lockup-dark.svg",
  ]) {
    it(`${f} is a self-contained, accessible SVG`, () => {
      const svg = read(join("assets", "logo", f));
      assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 \d+ \d+"/);
      assert.match(svg, /role="img" aria-label="Berthyard"/);
      assert.match(svg, /<title>Berthyard<\/title>/);
      assert.match(svg, /<\/svg>\n$/);
      // No external fonts, images or scripts: GitHub and npm render it as-is.
      assert.doesNotMatch(svg, /<text|<image|<script|href=|@import|font-family/);
    });
  }
});

describe("built CLI", () => {
  const bin = join(repoRoot, pkg.bin.berth ?? "");

  it("starts with a node shebang", () => {
    assert.match(readFileSync(bin, "utf8"), /^#!\/usr\/bin\/env node\n/);
  });

  it("runs as a real process and prints the version", () => {
    const r = spawnSync(process.execPath, [bin, "--version"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), pkg.version);
  });

  it("exits 3 with a message on stderr for a planned command", () => {
    const r = spawnSync(process.execPath, [bin, "review", "fix-login"], { encoding: "utf8" });
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^berth review: not implemented yet/);
  });

  it("is included in the published package files", () => {
    assert.ok(pkg.files.includes("dist/src"));
    assert.ok(statSync(bin).isFile());
  });
});
