# Contributing to Berthyard

Thanks for your interest. Berthyard is at an early stage, so the most useful contributions right now are:

- **Issues about your own repos.** Tell us what stack you would point `berth init` at and what it would need to detect.
- **Feedback on the [plan](docs/plan.md).** Open an issue or a discussion.

For code, please open an issue first so we can agree on the approach.

## Setup

```console
$ git clone https://github.com/Paul-Isache/berthyard
$ cd berthyard
$ npm install
$ npm run check
```

`npm run check` runs Biome, the TypeScript compiler and the test suite. CI runs the same command on Node 22 and 24, and a pull request needs it to pass.

## Conventions

- TypeScript, ES modules, no runtime dependencies unless there is a clear reason.
- Every `.ts` file starts with the SPDX header:

  ```ts
  // SPDX-License-Identifier: AGPL-3.0-only
  // Copyright (C) 2026 Paul Isache
  ```

  A test checks this.
- Tests use Node's built-in runner (`node:test`) and live in `test/`.
- Keep commands, `README.md` and `docs/plan.md` in sync. A test checks that every command in the plan's table exists in the CLI and the other way round.

## Licensing of contributions

Berthyard is licensed under AGPL-3.0-only. By submitting a contribution you agree that it is licensed under the same terms, and you confirm you have the right to submit it. Please sign off your commits (`git commit -s`) to certify the [Developer Certificate of Origin](https://developercertificate.org/).
