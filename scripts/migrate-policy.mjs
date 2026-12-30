#!/usr/bin/env node
// Offline only, stop the old writer first. Never accepts a fabricated live settings object.
import { parseArgs } from 'node:util';
import { migratePolicy } from '../lib/policy-migration.js';
try {
	const { values: opts } = parseArgs({ options: {
		'dry-run': { type: 'boolean' }, apply: { type: 'boolean' },
		source: { type: 'string' }, 'settings-file': { type: 'string' }, 'expected-rev': { type: 'string' },
	} });
	if (!!opts.apply === !!opts['dry-run'] || !process.env.DSH_HOME?.trim() || (opts.apply && (!opts.source || !opts['expected-rev']))) {
		throw new Error('Set DSH_HOME; use --dry-run or --apply --source file|legacy|settings --expected-rev REV [--settings-file EXPORTED_SCHEMA_1]');
	}
	const report = await migratePolicy({ apply: opts.apply, source: opts.source, settingsFile: opts['settings-file'], expectedRev: opts['expected-rev'] });
	console.log(JSON.stringify(report, null, 2));
	if (report.status === 'needs-review' || (opts.apply && report.status !== 'applied')) process.exitCode = 2;
} catch (error) {
	console.error(error.code ?? 'migration-error', error.message);
	process.exitCode = 1;
}
