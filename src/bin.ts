#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Paul Isache

import { run } from "./cli.js";

process.exitCode = run(process.argv.slice(2));
