#!/usr/bin/env node
// Explicit one-time legacy import CLI.
// Default: apply the import (idempotent). `--dry-run`: report only, zero writes.
// Optional `--source <dir>` / `--target <dir>` override DSH_HOME resolution.
import process from "node:process";
import { importLegacyData } from "../lib/legacy-import.js";

const args = process.argv.slice(2);
const opts = { dryRun: false };
for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	if (arg === "--dry-run") opts.dryRun = true;
	else if (arg === "--source") { opts.sourceDir = args[++i]; }
	else if (arg === "--target") { opts.targetDir = args[++i]; }
	else if (arg === "--help" || arg === "-h") {
		console.log("Usage: node scripts/import-legacy.mjs [--dry-run] [--source <legacy-team-link-dir>] [--target <new-team-agency-dir>]");
		process.exit(0);
	} else {
		console.error(`unknown argument: ${arg}`);
		process.exit(2);
	}
}
const report = importLegacyData(opts);
console.log(JSON.stringify(report, null, 2));
if (report.status === "error") process.exitCode = 1;
