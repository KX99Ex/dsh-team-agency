// Per-team explicit watchdog disarm (t-84 F5).
// Stored outside policy (no new top-level key): <DSH_HOME>/team-agency/watchdog-disarm.json.
// A team recorded here is skipped by ensureTeamAutoWatchdogs, including explicit arm-team;
// mute/unmute remain temporary delivery pauses and do not touch this switch.

import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";
import { describeError } from "./shared.js";
import { withLedgerLock } from "./ledger-io.js";

export function disarmFilePath() {
	const home = typeof process.env.DSH_HOME === "string" && process.env.DSH_HOME.trim() !== "" ? process.env.DSH_HOME : path.join(os.homedir(), ".dsh");
	return path.join(home, "team-agency", "watchdog-disarm.json");
}

/** Structural validation shared by sync/async readers: only schema=1 + non-empty string teams is a valid file. */
function parseDisarmDocument(parsed) {
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { error: "watchdog-disarm.json 顶层不是对象" };
	if (parsed.schema !== 1) return { error: `watchdog-disarm.json schema 必须为 1（读到 ${JSON.stringify(parsed.schema)}）` };
	if (!Array.isArray(parsed.teams)) return { error: "watchdog-disarm.json teams 必须是非空字符串数组" };
	if (parsed.teams.some((name) => typeof name !== "string" || name.trim() === "")) return { error: "watchdog-disarm.json teams 的每一项必须是非空字符串" };
	return { teams: new Set(parsed.teams) };
}

async function readState() {
	const file = disarmFilePath();
	try {
		const raw = await readFile(file, "utf8");
		const parsed = JSON.parse(raw);
		const checked = parseDisarmDocument(parsed);
		if (checked.error !== undefined) return { error: checked.error, file };
		return { teams: checked.teams, file };
	} catch (error) {
		if (error !== null && typeof error === "object" && error.code === "ENOENT") return { teams: new Set(), file };
		return { error: describeError(error), file };
	}
}

/** Synchronous state read for enforcement paths: ENOENT is truly empty; other errors are surfaced. */
export function readDisarmStateSync() {
	const file = disarmFilePath();
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8"));
		const checked = parseDisarmDocument(parsed);
		if (checked.error !== undefined) return { teams: new Set(), error: checked.error, file };
		return { teams: checked.teams, error: null, file };
	} catch (error) {
		if (error !== null && typeof error === "object" && error.code === "ENOENT") return { teams: new Set(), error: null, file };
		return { teams: new Set(), error: describeError(error), file };
	}
}

export async function readDisarmState() {
	const state = await readState();
	return { teams: state.teams ?? new Set(), error: state.error ?? null, file: state.file ?? disarmFilePath() };
}

async function writeState(teams, file) {
	await mkdir(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
	let created = false;
	let renamed = false;
	try {
		const handle = await open(tmp, "wx", 0o600);
		created = true;
		try {
			await handle.writeFile(JSON.stringify({ schema: 1, teams: [...teams].sort() }, null, 2) + "\n", "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		await rename(tmp, file);
		renamed = true;
	} finally {
		if (created && !renamed) {
			try { await rm(tmp, { force: true }); } catch { /* best-effort */ }
		}
	}
}

/** Read-only view for status/ensure (unreadable file ⇒ empty set; never throws). */
export async function disarmedTeamSet() {
	const state = await readState();
	if (state.error !== undefined) return new Set();
	return state.teams;
}

/** Synchronous read for timing-sensitive ensure paths (unreadable ⇒ empty; never throws). */
export function disarmedTeamSetSync() {
	return readDisarmStateSync().teams;
}

export async function isTeamDisarmed(name) {
	return (await disarmedTeamSet()).has(name);
}

/** Persist an explicit per-team disarm. Fail-closed on corrupt state; never removes names. */
export async function disarmTeam(name) {
	const file = disarmFilePath();
	try {
		return await withLedgerLock(file, async () => {
			const state = await readState();
			if (state.error !== undefined) return { error: `watchdog-disarm 状态读取失败（${state.error}）；本次未改动` };
			const changed = !state.teams.has(name);
			state.teams.add(name);
			if (changed) {
				try {
					await writeState(state.teams, file);
				} catch (error) {
					return { error: `watchdog-disarm 状态写入失败（${describeError(error)}）；本次未改动` };
				}
			}
			return { changed, teams: [...state.teams].sort() };
		});
	} catch (error) {
		return { error: `watchdog-disarm 写入失败（${describeError(error)}）` };
	}
}
