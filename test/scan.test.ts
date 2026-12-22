// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateManifest } from "../src/manifest.js";
import { classifyNodeRun, hasLiteralCredential, isPlaceholderScript } from "../src/scan/node.js";
import { globToRegExp, isSecretFile, MemoryRepo, projectDirs } from "../src/scan/repo.js";
import { projectName, scan } from "../src/scan/scan.js";
import { decide, majorOf, pythonMinorOf } from "../src/scan/signals.js";

const json = (v: unknown) => JSON.stringify(v, null, 2);
/** A GitHub Actions expression, and an environment reference as config files write it. */
const matrix = (key: string) => `$\{{ matrix.${key} }}`;
const envRef = "$".concat("{NPM_TOKEN}");

/** A pnpm + turbo monorepo with CI services, shaped like a real product repo. */
function monorepo(): MemoryRepo {
  return new MemoryRepo(
    {
      "package.json": json({
        name: "acme-platform",
        packageManager: "pnpm@9.15.0+sha512.abc",
        engines: { node: ">=22.12" },
        scripts: {
          typecheck: "turbo run typecheck",
          test: "turbo run test",
          build: "turbo run build",
          lint: "biome check .",
        },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "package-lock.json": "{}",
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'packages/*'\n  - infra\n",
      "apps/api/package.json": json({ name: "@acme/api", dependencies: { fastify: "^5" } }),
      "apps/web/package.json": json({
        name: "@acme/web",
        scripts: { dev: "vite --port 5173" },
        devDependencies: { "@playwright/test": "^1" },
      }),
      "packages/shared/package.json": json({ name: "@acme/shared" }),
      "infra/package.json": json({ name: "@acme/infra" }),
      "docs/package.json": json({ name: "not-a-workspace" }),
      ".env.example":
        "# comment\nDATABASE_URL=postgres://localhost/acme\nexport API_KEY=\nlower_case=1\n",
      ".env": "SECRET=do-not-read\n",
      "apps/api/Dockerfile": "FROM node:22\nRUN apt-get install -y cmake libcurl4-openssl-dev\n",
      ".github/workflows/ci.yml": `name: CI
on: [pull_request]
env:
  NODE_VERSION: "22"
jobs:
  build-test:
    runs-on: ubuntu-latest
    services:
      dynamodb:
        image: amazon/dynamodb-local:2.5.2
        ports: ["8000:8000"]
    steps:
      - uses: actions/checkout@v4
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v4
        with:
          node-version: \${{ env.NODE_VERSION }}
      - name: Install dependencies
        run: pnpm install --frozen-lockfile
      - name: Typecheck
        run: pnpm typecheck
      - name: Unit tests
        run: pnpm test
        env:
          DYNAMO_ENDPOINT: http://localhost:8000
      - name: Lint
        run: npx biome check .
      - name: Build web
        run: pnpm build --filter=@acme/web
      - name: Browsers
        working-directory: apps/web
        run: npx playwright install --with-deps chromium
  db:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_PASSWORD: test
        ports: ["5432:5432"]
    env:
      DATABASE_URL: postgres://postgres:test@localhost:5432/postgres
    steps:
      - run: pnpm --filter @acme/api test
`,
      ".github/workflows/deploy.yml":
        "name: Deploy\njobs:\n  d:\n    steps:\n      - run: npm ci\n",
    },
    "/work/acme",
  );
}

describe("scan: pnpm monorepo", () => {
  const { manifest: m, buildInputs } = scan(monorepo());

  it("produces a valid manifest named after the directory", () => {
    assert.deepEqual(validateManifest(m), []);
    assert.equal(m.project, "acme");
  });

  it("agrees on Node 22 from CI and engines, with high confidence", () => {
    assert.equal(m.runtime.node?.version, "22");
    assert.equal(m.runtime.node?.confidence, "high");
    assert.match(m.runtime.node?.source ?? "", /ci\.yml/);
    assert.match(m.runtime.node?.source ?? "", /engines/);
  });

  it("picks pnpm from packageManager, notes the stray npm lockfile", () => {
    assert.equal(m.packageManager.node?.name, "pnpm");
    assert.equal(m.packageManager.node?.version, "9.15.0");
    assert.equal(m.packageManager.node?.confidence, "high");
    assert.ok(m.notes.some((n) => n.includes("package-lock.json is also present")));
  });

  it("takes commands from CI, confirmed by package.json scripts", () => {
    assert.equal(m.commands.install?.run, "pnpm install --frozen-lockfile");
    assert.equal(m.commands.typecheck?.run, "pnpm typecheck");
    assert.equal(m.commands.typecheck?.confidence, "high");
    assert.equal(m.commands.test?.run, "pnpm test");
    assert.equal(m.commands.lint?.run, "npx biome check .");
    assert.equal(m.commands.lint?.confidence, "high");
  });

  it("ignores filtered and narrower CI steps, falling back to the build script", () => {
    assert.equal(m.commands.build?.run, "pnpm build");
    assert.equal(m.commands.build?.confidence, "medium");
  });

  it("finds workspaces from pnpm-workspace.yaml and nothing else", () => {
    assert.deepEqual(m.workspaces, ["apps/api", "apps/web", "infra", "packages/shared"]);
  });

  it("finds CI services and how tests reach them", () => {
    assert.equal(m.services.dynamodb?.image, "amazon/dynamodb-local:2.5.2");
    assert.deepEqual(m.services.dynamodb?.connect, { DYNAMO_ENDPOINT: "http://dynamodb:8000" });
    assert.deepEqual(m.services.postgres?.connect, {
      DATABASE_URL: "postgres://postgres:test@postgres:5432/postgres",
    });
  });

  it("reads env names from .env.example but never reads .env", () => {
    assert.deepEqual(m.env.required, ["DATABASE_URL", "API_KEY", "lower_case"]);
    assert.ok(!JSON.stringify(m).includes("do-not-read"));
  });

  it("does not take build tools from a deploy Dockerfile", () => {
    assert.deepEqual(m.osPackages, []);
  });

  it("finds the dev port and notes Playwright", () => {
    assert.deepEqual(m.ports, [
      { name: "web", container: 5173, source: "apps/web/package.json scripts.dev" },
    ]);
    assert.ok(m.notes.some((n) => n.includes("Playwright is used in apps/web")));
  });

  it("ignores deploy workflows", () => {
    assert.ok(m.notes.some((n) => n.includes("deploy.yml")));
  });

  it("lists the lockfile and every workspace manifest as build inputs", () => {
    assert.deepEqual(buildInputs, [
      "apps/api/package.json",
      "apps/web/package.json",
      "infra/package.json",
      "package.json",
      "packages/shared/package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
  });

  it("gives the agent's credentials to pass from the host", () => {
    assert.deepEqual(m.env.fromHost, ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
    assert.deepEqual(scan(monorepo(), { agent: "codex" }).manifest.env.fromHost, [
      "OPENAI_API_KEY",
    ]);
  });

  it("has nothing unresolved", () => {
    assert.deepEqual(m.unresolved, []);
  });
});

describe("scan: smaller Node projects", () => {
  it("npm with .nvmrc and npm's placeholder test script", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({
          scripts: { test: 'echo "Error: no test specified" && exit 1', build: "tsc" },
        }),
        "package-lock.json": "{}",
        ".nvmrc": "v20.11.1\n",
      }),
    );
    assert.equal(m.runtime.node?.version, "20.11.1");
    assert.equal(m.runtime.node?.confidence, "medium");
    assert.equal(m.commands.install?.run, "npm ci");
    assert.equal(m.commands.test, undefined);
    assert.equal(m.commands.build?.run, "npm run build");
    assert.ok(
      m.unresolved.some((u) => u.field === "commands.test" && u.reason.includes("placeholder")),
    );
  });

  it("npm without a lockfile installs, and an old engines range is kept", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ engines: { node: ">=6" }, scripts: { test: "mocha" } }),
      }),
    );
    assert.equal(m.commands.install?.run, "npm install");
    assert.equal(m.runtime.node?.version, "6");
    assert.ok(m.unresolved.some((u) => u.field === "packageManager.node"));
  });

  it("yarn berry", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ packageManager: "yarn@4.5.0", scripts: { test: "vitest run" } }),
        "yarn.lock": "",
        ".yarnrc.yml": "nodeLinker: node-modules\n",
      }),
    );
    assert.equal(m.packageManager.node?.name, "yarn");
    assert.equal(m.commands.install?.run, "yarn install --immutable");
    assert.equal(m.commands.test?.run, "yarn test");
  });

  it("a CI matrix resolves to its highest Node version", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ scripts: { test: "node --test" } }),
        "package-lock.json": "{}",
        ".github/workflows/test.yml":
          "jobs:\n  t:\n    strategy:\n      matrix:\n        node: [18, 20, 22]\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: $" +
          "{{ matrix.node }}\n      - run: npm ci\n      - run: npm test\n",
      }),
    );
    assert.equal(m.runtime.node?.version, "22");
    assert.equal(m.commands.test?.run, "npm test");
    assert.equal(m.commands.test?.confidence, "high");
  });

  it("disagreeing Node versions give low confidence and a note", () => {
    const { manifest: m } = scan(
      new MemoryRepo({ "package.json": json({ engines: { node: "^18" } }), ".nvmrc": "22" }),
    );
    assert.equal(m.runtime.node?.version, "22");
    assert.equal(m.runtime.node?.confidence, "low");
    assert.ok(m.notes.some((n) => n.startsWith("Node version: .nvmrc says 22")));
  });

  it("derives commands from a package manager locked in berth.yaml", () => {
    const repo = new MemoryRepo({
      "package.json": json({ scripts: { test: "jest" } }),
      "yarn.lock": "",
      "package-lock.json": "{}",
    });
    assert.equal(scan(repo).manifest.commands.test?.run, "yarn test");
    const { manifest: m } = scan(repo, {
      nodePackageManager: { name: "npm", confidence: "high", locked: true },
    });
    assert.equal(m.packageManager.node?.name, "npm");
    assert.equal(m.packageManager.node?.locked, true);
    assert.equal(m.commands.install?.run, "npm ci");
    assert.equal(m.commands.test?.run, "npm test");
    assert.ok(m.notes.some((n) => n.includes("yarn.lock is also present")));
  });

  it("services from docker-compose", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({}),
        "docker-compose.yml":
          "services:\n  redis:\n    image: redis:7\n    ports: ['6379:6379']\n  app:\n    build: .\n",
      }),
    );
    assert.deepEqual(m.services.redis, {
      image: "redis:7",
      source: "docker-compose.yml",
      ports: [6379],
    });
    assert.equal(m.services.app, undefined);
  });
});

describe("scan: Python", () => {
  it("uv with pytest, ruff and mypy", () => {
    const { manifest: m, buildInputs } = scan(
      new MemoryRepo({
        "pyproject.toml": `[project]\nname = "svc"\nrequires-python = ">=3.11"\ndependencies = ["fastapi>=0.110"]\n\n[dependency-groups]\ndev = ["pytest>=8", "ruff", "mypy"]\n`,
        "uv.lock": "",
        ".python-version": "3.12\n",
        "tests/test_app.py": "def test_ok(): pass\n",
      }),
    );
    assert.equal(m.runtime.python?.version, "3.12");
    assert.equal(m.runtime.python?.confidence, "low");
    assert.equal(m.packageManager.python?.name, "uv");
    assert.equal(m.commands.install?.run, "uv sync --frozen");
    assert.equal(m.commands.test?.run, "uv run pytest");
    assert.equal(m.commands.lint?.run, "uv run ruff check .");
    assert.equal(m.commands.typecheck?.run, "uv run mypy .");
    assert.deepEqual(buildInputs, ["pyproject.toml", "uv.lock"]);
  });

  it("poetry", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "pyproject.toml": `[tool.poetry]\nname = "x"\n[tool.poetry.dependencies]\npython = "^3.10"\n[tool.poetry.group.dev.dependencies]\npytest = "*"\n`,
        "poetry.lock": "",
      }),
    );
    assert.equal(m.packageManager.python?.name, "poetry");
    assert.equal(m.runtime.python?.version, "3.10");
    assert.equal(m.commands.install?.run, "poetry install --no-interaction");
    assert.equal(m.commands.test?.run, "poetry run pytest");
  });

  it("requirements files with a native dependency", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "requirements.txt": "django==5.0\npsycopg2==2.9\n",
        "requirements-dev.txt": "# tools\npytest\n-r requirements.txt\n",
      }),
    );
    assert.equal(m.packageManager.python?.name, "pip");
    assert.equal(
      m.commands.install?.run,
      "python -m pip install -r requirements-dev.txt -r requirements.txt",
    );
    assert.equal(m.commands.test?.run, "python -m pytest");
    assert.deepEqual(m.osPackages, ["build-essential", "libpq-dev"]);
  });

  it("Node and Python in one repo chain their installs", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ scripts: { test: "vitest" } }),
        "package-lock.json": "{}",
        "pyproject.toml": `[project]\nname="x"\ndependencies=["pytest"]\n`,
        "uv.lock": "",
      }),
    );
    assert.equal(m.commands.install?.run, "npm ci && uv sync --frozen");
    assert.equal(m.commands.test?.run, "npm test && uv run pytest");
  });
});

describe("scan: where the project is", () => {
  it("uses the only project in a subdirectory", () => {
    const { manifest: m, buildInputs } = scan(
      new MemoryRepo({
        "README.md": "",
        "server/package.json": json({ scripts: { test: "jest" } }),
        "server/package-lock.json": "{}",
      }),
    );
    assert.equal(m.workdir, "server");
    assert.equal(m.commands.test?.run, "npm test");
    assert.deepEqual(buildInputs, ["server/package-lock.json", "server/package.json"]);
  });

  it("asks which project when there are several", () => {
    const repo = new MemoryRepo({ "a/package.json": "{}", "b/pyproject.toml": "" });
    const { manifest: m } = scan(repo);
    assert.equal(m.workdir, undefined);
    assert.ok(m.unresolved.some((u) => u.field === "workdir" && u.reason.includes("a, b")));
    assert.equal(scan(repo, { workdir: "b" }).manifest.workdir, "b");
  });

  it("falls back to git and the agent when there is no project", () => {
    const { manifest: m } = scan(new MemoryRepo({ "README.md": "# hi" }));
    assert.deepEqual(m.runtime, {});
    assert.ok(m.unresolved.some((u) => u.field === "runtime"));
    assert.deepEqual(validateManifest(m), []);
  });

  it("projectDirs skips nested projects", () => {
    const repo = new MemoryRepo({
      "a/package.json": "",
      "a/b/package.json": "",
      "c/d/package.json": "",
    });
    assert.deepEqual(projectDirs(repo), ["a", "c/d"]);
  });
});

describe("scan helpers", () => {
  it("classifies CI commands", () => {
    assert.equal(classifyNodeRun("pnpm install --frozen-lockfile"), "install");
    assert.equal(classifyNodeRun("npm ci"), "install");
    assert.equal(classifyNodeRun("pnpm test"), "test");
    assert.equal(classifyNodeRun("npm run test"), "test");
    assert.equal(classifyNodeRun("npx vitest run"), "test");
    assert.equal(classifyNodeRun("pnpm typecheck"), "typecheck");
    assert.equal(classifyNodeRun("npx tsc --noEmit"), "typecheck");
    assert.equal(classifyNodeRun("npx biome check ."), "lint");
    assert.equal(classifyNodeRun("pnpm build"), "build");
    for (const narrow of [
      "pnpm --filter @a/b test",
      "pnpm test:e2e",
      "pnpm build --filter=web",
      "npx playwright install",
      "pnpm --filter @a/infra synth",
      "echo hi",
      "pnpm test\npnpm lint",
    ]) {
      assert.equal(classifyNodeRun(narrow), undefined, narrow);
    }
  });

  it("does not take a tool setup step or a matrix command for the project's own", () => {
    for (const setup of [
      "npm install -g pnpm",
      "npm install --global npm@latest",
      "npm i typescript@5",
      "npm ci && npm run build",
      `npx jest --shard=${matrix("shard")}`,
      `pnpm test ${matrix("suite")}`,
    ]) {
      assert.equal(classifyNodeRun(setup), undefined, setup);
    }
    assert.equal(classifyNodeRun("npm install --legacy-peer-deps"), "install");
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ name: "x", scripts: { test: "node --test" } }),
        "package-lock.json": "{}",
        ".github/workflows/ci.yml":
          "jobs:\n  t:\n    steps:\n      - run: npm install -g npm@latest\n      - run: npm ci\n",
      }),
    );
    assert.equal(m.commands.install?.run, "npm ci");
  });

  it("takes a Python test command from CI only from a step that runs pytest", () => {
    const ci = (steps: string) =>
      scan(
        new MemoryRepo({
          "requirements.txt": "flask\n",
          "test_app.py": "",
          ".github/workflows/ci.yml": `jobs:\n  t:\n    steps:\n${steps}`,
        }),
      ).manifest.commands.test?.run;
    assert.equal(ci("      - run: pip install pytest pytest-cov\n"), undefined);
    assert.equal(ci(`      - run: pytest tests/${matrix("suite")}\n`), undefined);
    assert.equal(ci("      - run: pytest\n        working-directory: other\n"), undefined);
    assert.equal(
      ci("      - run: pip install pytest\n      - run: python -m pytest -q\n"),
      "python -m pytest -q",
    );
    assert.equal(ci("      - run: coverage run -m pytest\n"), "coverage run -m pytest");
  });

  it("names the project so that Docker accepts the image name", () => {
    const name = (root: string) => projectName(new MemoryRepo({}, root));
    assert.equal(name("/x/Project (copy)"), "project-copy");
    assert.equal(name("/x/my.app_v2"), "my.app_v2");
    assert.equal(name("/x/a__b..c"), "a-b-c");
    assert.equal(name("/x/---"), "project");
  });

  it("keeps a registry credential out of the image", () => {
    assert.ok(hasLiteralCredential("//registry.npmjs.org/:_authToken=npm_abc123\n"));
    assert.ok(hasLiteralCredential('npmAuthToken: "abc"\n'));
    assert.ok(!hasLiteralCredential(`//registry.npmjs.org/:_authToken=${envRef}\n`));
    assert.ok(!hasLiteralCredential(`npmAuthToken: "${envRef}"\nalways-auth=true\n`));
    const files = { "package.json": json({ name: "x" }), "package-lock.json": "{}" };
    const leaky = scan(new MemoryRepo({ ...files, ".npmrc": "//r.example/:_authToken=abc\n" }));
    assert.ok(!leaky.buildInputs.includes(".npmrc"));
    assert.match(leaky.manifest.notes.join("\n"), /\.npmrc holds a registry credential/);
    const fine = scan(new MemoryRepo({ ...files, ".npmrc": "save-exact=true\n" }));
    assert.ok(fine.buildInputs.includes(".npmrc"));
  });

  it("writes service names and ports that berth.yaml accepts", () => {
    const { manifest: m } = scan(
      new MemoryRepo({
        "package.json": json({ name: "x", scripts: { dev: "vite --port 99999" } }),
        "compose.yaml":
          "services:\n  My.DB:\n    image: postgres:16\n  _cache:\n    image: redis:7\n",
      }),
    );
    assert.deepEqual(Object.keys(m.services).sort(), ["cache", "my-db"]);
    assert.deepEqual(m.ports, []);
    assert.deepEqual(validateManifest(m), []);
  });

  it("recognises npm's placeholder test script", () => {
    assert.ok(isPlaceholderScript('echo "Error: no test specified" && exit 1'));
    assert.ok(!isPlaceholderScript("jest"));
    assert.ok(!isPlaceholderScript(undefined));
  });

  it("versions", () => {
    assert.equal(majorOf(">=22.12"), "22");
    assert.equal(majorOf("^18 || ^20"), "20");
    assert.equal(majorOf("v22.11.0"), "22");
    assert.equal(majorOf("lts/*"), undefined);
    // An upper bound excludes its own major.
    assert.equal(majorOf(">=18 <21"), "20");
    assert.equal(majorOf(">=14.17.0 <19.0.0"), "18");
    assert.equal(majorOf(">=16 <=18"), "18");
    assert.equal(majorOf(">=18.0.0 <20.5"), "20");
    assert.equal(majorOf("18.x"), "18");
    assert.equal(pythonMinorOf(">=3.11,<4"), "3.11");
    assert.equal(pythonMinorOf("3"), undefined);
  });

  it("decide weighs agreement", () => {
    assert.equal(decide([]), undefined);
    assert.equal(decide([{ value: "a", source: "x" }])?.confidence, "medium");
    assert.equal(
      decide([
        { value: "a", source: "x" },
        { value: "a", source: "y" },
      ])?.confidence,
      "high",
    );
    const split = decide([
      { value: "a", source: "x" },
      { value: "b", source: "y" },
    ]);
    assert.equal(split?.confidence, "low");
    assert.match(split?.conflict ?? "", /x says a, but y says b/);
    const mostly = decide([
      { value: "a", source: "x" },
      { value: "a", source: "y" },
      { value: "b", source: "z" },
    ]);
    assert.equal(mostly?.confidence, "high");
  });

  it("globs and secret files", () => {
    assert.ok(globToRegExp("apps/*").test("apps/web"));
    assert.ok(!globToRegExp("apps/*").test("apps/web/x"));
    assert.ok(globToRegExp("packages/**").test("packages/a/b"));
    assert.ok(globToRegExp("./tools/").test("tools"));
    assert.ok(globToRegExp("{apps,packages}/*").test("packages/ui"));
    assert.ok(!globToRegExp("{apps,packages}/*").test("tools/ui"));
    assert.ok(globToRegExp("a{b").test("a{b"));
    for (const f of [
      ".env",
      ".env.local",
      "config/.env.production",
      "certs/server.key",
      "id_rsa",
    ]) {
      assert.ok(isSecretFile(f), f);
    }
    for (const f of [".env.example", ".env.sample", "src/env.ts", "keys.ts"])
      assert.ok(!isSecretFile(f), f);
  });
});
