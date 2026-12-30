// ---------------------------------------------------------------------------
// 台账物理写入底座（t-84 F2）
//
// 只做三件事：
//   1. 读一份台账的「活跃 + 同队 archive 同族」快照（LedgerSnapshot）；
//   2. 用「进程内路径队列 + 跨进程独占文件锁」把同一物理路径的写入串行化；
//   3. 提供 decisions / tasks 的受锁追加助手。
//
// 边界：本档只依赖 node:fs/promises / node:path / ./shared.js / ./ledger.js。
// 不导入入口、team-tools 等上层域（模块图单向，Rr4 无环）。
// ---------------------------------------------------------------------------

import { appendFile, mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { decisionRow, ledgerTransitionGate, parseTasksRow, tasksRow, TASK_ID_RE } from "./ledger.js";
import { describeError } from "./shared.js";

/** 与 team-tools.js 的归档正文标记同字面；本档不导入 team-tools（避免环）。 */
export const LEDGER_ARCHIVE_BODY_MARKER = "--- 以下为搬走的行（逐字，未改动）---";
const ARCHIVE_POINTER_PREFIX = "> 归档指针：";
const LOCK_SUFFIX = ".lock";
/** 跨进程锁短暂等待上限；超时只报 busy，**绝不删/抢别人的锁**。 */
export const LEDGER_LOCK_TIMEOUT_MS = 3000;
const LEDGER_LOCK_RETRY_MS = 15;
const LEDGER_KINDS = new Set(["decisions", "tasks"]);

function errorCode(error) {
	return error !== null && typeof error === "object" && typeof error.code === "string" ? error.code : undefined;
}

/** 台账种类：只认 decisions.md / tasks.md（其余文件不进入本底座）。 */
export function ledgerKindOf(file) {
	const base = path.basename(String(file ?? ""));
	if (base === "tasks.md") return "tasks";
	if (base === "decisions.md") return "decisions";
	return null;
}

/** 同一物理路径的规范形式（resolve 后按平台折叠大小写；锁键用它）。 */
export function canonicalLedgerPath(file) {
	return path.resolve(String(file ?? ""));
}

function lockKeyOf(file) {
	const canonical = canonicalLedgerPath(file);
	return process.platform === "win32" ? canonical.toLowerCase() : canonical;
}

/** 跨进程锁文件的位置（与台账同目录；异常残留锁只诊断，不自动删除）。 */
export function ledgerLockPath(file) {
	return `${canonicalLedgerPath(file)}${LOCK_SUFFIX}`;
}

function physicalLines(text) {
	const value = String(text ?? "");
	if (value === "") return [];
	const lines = value.split(/\r?\n/u);
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** 归档正文（标记之后的全部行，逐字）；不是本工具写的档 ⇒ null。 */
function archiveBodyLines(text) {
	const lines = physicalLines(text);
	const marker = lines.indexOf(LEDGER_ARCHIVE_BODY_MARKER);
	return marker === -1 ? null : lines.slice(marker + 1);
}

function issue(code, message, extra = {}) {
	return { code, message, ...extra };
}

/** 人可读的问题汇总（写拒绝与只读诊断共用一处，避免两处措辞分叉）。 */
export function formatLedgerIssues(snapshotOrIssues) {
	const list = Array.isArray(snapshotOrIssues) ? snapshotOrIssues : (Array.isArray(snapshotOrIssues?.issues) ? snapshotOrIssues.issues : []);
	return list.map((entry) => entry.message ?? String(entry)).join("；");
}

function emptySnapshot(file, kind) {
	const canonicalPath = canonicalLedgerPath(file);
	return {
		canonicalPath,
		kind,
		live: { path: canonicalPath, exists: false, text: "", rows: [] },
		archiveBodies: [],
		maxSeq: 0,
		maxTask: 0,
		byTask: {},
		rows: [],
		issues: [],
	};
}

/**
 * 读取一份台账的完整快照（**零写入**）。
 *
 * 形状：{ canonicalPath, kind, live:{path,exists,text,rows}, archiveBodies:[{name,path,text,rows}],
 *         maxSeq, maxTask, byTask:{t-<n>:rows[]}, rows, issues:[{code,message,...}] }
 *
 * 停止写的问题只在**结构性损坏**上产生：活跃/归档读失败、归档无正文标记、
 * 归档指针缺页、同 seq 异文冲突、尾行未换行、超安全整数。完整的不可解析行仍按
 * 既有读面口径计入/跳过（不因为一行手写坏行就把整本台账判死）。
 */
export async function readLedgerSnapshot(file) {
	const canonicalPath = canonicalLedgerPath(file);
	const kind = ledgerKindOf(canonicalPath);
	if (!LEDGER_KINDS.has(kind)) {
		const snapshot = emptySnapshot(canonicalPath, kind ?? "unknown");
		snapshot.issues.push(issue("unknown-ledger", `不是可锁定的台账文件：${canonicalPath}`));
		return snapshot;
	}
	const snapshot = emptySnapshot(canonicalPath, kind);
	const issues = snapshot.issues;
	const seenSeq = new Map(); // seq -> { line, source }
	const liveRows = [];
	const allRows = [];
	const byTask = snapshot.byTask;
	const archiveRowsByName = new Map();
	const archiveIndex = path.join(path.dirname(canonicalPath), "archive");

	/** 扫描一段正文行；返回解析出的行（纯数据），同时汇总 maxSeq/maxTask/byTask/issues。 */
	const scan = (lines, source, targetRows) => {
		const localRows = [];
		for (const line of lines) {
			if (line.trim() === "") continue;
			if (line.startsWith(ARCHIVE_POINTER_PREFIX)) continue;
			const trimmed = line.trim();
			const seqMatched = /^(\d+)\s*\|/u.exec(trimmed);
			if (seqMatched === null) continue; // 手写说明/归档头等非账行：既有的不可解析口径
			const seq = Number(seqMatched[1]);
			if (!Number.isSafeInteger(seq)) {
				issues.push(issue("unsafe-seq", `${source} 出现超出安全整数范围的 seq：${seqMatched[1]}`, { path: canonicalPath, source }));
			} else {
				const previous = seenSeq.get(seq);
				if (previous !== undefined) {
					if (previous.line === trimmed) continue; // 同 seq 同文（归档中断副本）：只算一次
					issues.push(issue("seq-conflict", `${source} 与 ${previous.source} 的 seq #${seq} 内容不同（同号异文）`, { path: canonicalPath, seq, sources: [previous.source, source] }));
					continue;
				}
				seenSeq.set(seq, { line: trimmed, source });
				if (seq > snapshot.maxSeq) snapshot.maxSeq = seq;
			}
			if (kind === "tasks") {
				const parsed = parseTasksRow(trimmed);
				if (parsed === null) continue; // 既有口径：不可解析行不计入派生/登记
				const number = Number(parsed.task.slice(2));
				if (!Number.isSafeInteger(number)) {
					issues.push(issue("unsafe-task-id", `文件里已有超出安全整数范围的任务号 ${parsed.task}`, { path: canonicalPath, task: parsed.task, source }));
					continue;
				}
				const row = { seq: parsed.seq, iso: parsed.iso, author: parsed.author, kind: parsed.kind, task: parsed.task, raw: trimmed };
				localRows.push(row);
				if (!Array.isArray(byTask[row.task])) byTask[row.task] = [];
				byTask[row.task].push(row);
				if (number > snapshot.maxTask) snapshot.maxTask = number;
			} else {
				const parts = trimmed.split("|");
				if (parts.length < 4) continue;
				localRows.push({ seq, iso: parts[1].trim(), author: parts[2].trim(), body: parts.slice(3).join("|").trim(), raw: trimmed });
			}
		}
		if (Array.isArray(targetRows)) targetRows.push(...localRows);
		allRows.push(...localRows);
		return localRows;
	};

	// 1) 活跃档
	try {
		const text = await readFile(canonicalPath, "utf8");
		snapshot.live.exists = true;
		snapshot.live.text = text;
		if (text !== "" && !text.endsWith("\n")) {
			issues.push(issue("tail-unterminated", `${kind}.md 尾行未以换行结束（上次写入可能被截断）；拒绝续写，请人工核对`, { path: canonicalPath }));
		}
		const live = scan(physicalLines(text), `${kind}.md`, liveRows);
		snapshot.live.rows = live;
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			issues.push(issue("live-unreadable", `${kind}.md 无法读取（${describeError(error)}）`, { path: canonicalPath, code: errorCode(error) }));
		}
		snapshot.live.exists = false;
	}

	// 2) 同队 archive/ 下同族归档
	let archiveNames = [];
	try {
		archiveNames = (await readdir(archiveIndex)).filter((name) => name.startsWith(`${kind}-`) && name.endsWith(".md")).sort();
	} catch (error) {
		if (errorCode(error) !== "ENOENT") {
			issues.push(issue("archive-dir-unreadable", `archive/ 目录无法读取（${describeError(error)}）`, { path: archiveIndex }));
		}
	}
	const foundArchiveNames = new Set();
	for (const name of archiveNames) {
		const archivePath = path.join(archiveIndex, name);
		let text;
		try {
			text = await readFile(archivePath, "utf8");
		} catch (error) {
			issues.push(issue("archive-unreadable", `归档 ${name} 无法读取（${describeError(error)}）`, { path: archivePath }));
			continue;
		}
		const body = archiveBodyLines(text);
		if (body === null) {
			issues.push(issue("archive-corrupt", `归档 ${name} 缺少正文标记（损坏或不是本插件写的归档）`, { path: archivePath }));
			continue;
		}
		foundArchiveNames.add(name);
		const rows = scan(body, `archive/${name}`, null);
		archiveRowsByName.set(name, rows);
		snapshot.archiveBodies.push({ name, path: archivePath, text, rows });
	}

	// 3) 活跃档头部的归档指针必须都能在同队同族归档里找到页面
	if (snapshot.live.exists) {
		for (const line of physicalLines(snapshot.live.text)) {
			if (!line.startsWith(ARCHIVE_POINTER_PREFIX)) continue;
			const matched = /archive\/([^（\s]+\.md)/u.exec(line);
			if (matched === null) {
				issues.push(issue("bad-pointer", "活跃档头的归档指针缺少 archive/<name>.md 目标", { path: canonicalPath }));
				continue;
			}
			if (!foundArchiveNames.has(matched[1])) {
				issues.push(issue("missing-archive", `归档指针指向的 archive/${matched[1]} 不存在或不可读`, { path: canonicalPath, archive: matched[1] }));
			}
		}
	}

	// 4) 稳定排序（seq 升序；同 seq 已被去重/标冲突）
	allRows.sort((left, right) => left.seq - right.seq);
	for (const task of Object.keys(byTask)) byTask[task].sort((left, right) => left.seq - right.seq);
	snapshot.rows = allRows;
	snapshot.live.rows = liveRows;
	for (const entry of snapshot.archiveBodies) entry.rows = archiveRowsByName.get(entry.name) ?? [];
	return snapshot;
}

// ---------------------------------------------------------------------------
// 物理路径写锁：进程内队列 + 跨进程独占文件锁
// ---------------------------------------------------------------------------

const queues = new Map();

/**
 * 在 `file` 的物理路径写锁内执行 `fn`（异步）。
 *
 * - 同进程：同一 canonicalPath 的调用按 Promise 队列串行（tasks/decisions/archive 共用）；
 * - 跨进程：在同目录以 `wx` 创建 `<file>.lock`。已存在则短等待后报 `ELOCKED`，
 *   **不删、不抢、不凭超时接管**（异常残留锁由人核对后清理）；
 * - fn 抛错原样传播；锁总会释放（且只释放自己拿到的锁）。
 */
export async function withLedgerLock(file, fn) {
	const canonicalPath = canonicalLedgerPath(file);
	const key = lockKeyOf(canonicalPath);
	const previous = queues.get(key) ?? Promise.resolve();
	let releaseGate;
	const gate = new Promise((resolve) => { releaseGate = resolve; });
	const tail = previous.catch(() => {}).then(() => gate);
	queues.set(key, tail);
	await previous.catch(() => {});
	const lockPath = ledgerLockPath(canonicalPath);
	let handle = null;
	let acquired = false;
	try {
		await mkdir(path.dirname(canonicalPath), { recursive: true });
		const deadline = Date.now() + LEDGER_LOCK_TIMEOUT_MS;
		for (;;) {
			try {
				handle = await open(lockPath, "wx");
				break;
			} catch (error) {
				if (errorCode(error) === "EEXIST") {
					if (Date.now() >= deadline) {
						const busy = new Error(`台账写锁被占用（${lockPath}）；未删除或抢占既有锁，请确认持有者结束后重试`);
						busy.code = "ELOCKED";
						throw busy;
					}
					await new Promise((resolve) => setTimeout(resolve, LEDGER_LOCK_RETRY_MS));
					continue;
				}
				throw error;
			}
		}
		acquired = true;
		await handle.writeFile(JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), "utf8");
		await handle.close();
		handle = null;
		return await fn();
	} finally {
		if (handle !== null) {
			try { await handle.close(); } catch { /* best-effort */ }
		}
		if (acquired) {
			try { await rm(lockPath, { force: true }); } catch { /* 释放失败由下一次 busy 诊断暴露 */ }
		}
		releaseGate();
		if (queues.get(key) === tail) queues.delete(key);
	}
}

// ---------------------------------------------------------------------------
// 受锁追加助手（index / read-surface / recovery / team-tools 共用）
// ---------------------------------------------------------------------------

async function recheckLiveText(file, expected) {
	try {
		return (await readFile(file, "utf8")) === expected;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return expected === "";
		return false;
	}
}

/** 在锁内重读并追加一条 decisions 行；失败返回 {error}，零写入。 */
export async function appendDecisionLedger({ file, author, text, at = new Date() }) {
	const decisionFile = canonicalLedgerPath(file);
	try {
		return await withLedgerLock(decisionFile, async () => {
			const snapshot = await readLedgerSnapshot(decisionFile);
			if (snapshot.issues.length > 0) return { error: `decisions.md 台账损坏/待核对，拒绝写入：${formatLedgerIssues(snapshot)}` };
			const seq = snapshot.maxSeq + 1;
			if (!Number.isSafeInteger(seq)) return { error: `decisions.md 的 seq 超出安全整数范围（${snapshot.maxSeq} + 1）；拒绝写入` };
			const row = decisionRow(seq, at.toISOString(), author, text);
			if (!(await recheckLiveText(decisionFile, snapshot.live.text))) {
				return { error: "decisions.md 在写入前发生漂移（被其他进程改写），拒绝写入；请重新读取后重试" };
			}
			try {
				await mkdir(path.dirname(decisionFile), { recursive: true });
				await appendFile(decisionFile, `${row}\n`, "utf8");
			} catch (error) {
				return { error: `decisions.md 写入出错（${describeError(error)}）` };
			}
			return { ok: true, seq, path: decisionFile, row };
		});
	} catch (error) {
		if (errorCode(error) === "ELOCKED") return { error: error.message };
		return { error: `decisions.md 写入出错（${describeError(error)}）` };
	}
}

/** 在锁内重读并追加一条 tasks 行（含 plan 分号、任务登记校验、可选迁移表门）；失败零写入。 */
export async function appendTaskLedger({ file, kind, taskArg, text, author, gateOn = false, managedGuard = undefined, at = new Date() }) {
	const tasksFile = canonicalLedgerPath(file);
	const refusePlan = (reason) => `tasks.md 的 kind=plan 分配被拒绝——${reason}（插件只分配安全整数任务号，不钳制、也不猜；请先手工修掉那一行）。`;
	try {
		return await withLedgerLock(tasksFile, async () => {
			const snapshot = await readLedgerSnapshot(tasksFile);
			if (snapshot.issues.length > 0) {
				const unsafeTasks = snapshot.issues.filter((entry) => entry.code === "unsafe-task-id");
				if (kind === "plan" && unsafeTasks.length > 0 && snapshot.issues.every((entry) => entry.code === "unsafe-task-id" || entry.code === "unsafe-seq")) {
					return { error: refusePlan(`文件里已有超出安全整数范围的任务号 ${unsafeTasks.map((entry) => entry.task).join("、")}`) };
				}
				return { error: `tasks.md 台账损坏/待核对，拒绝写入：${formatLedgerIssues(snapshot)}` };
			}
			const taskGiven = taskArg !== undefined && taskArg !== null;
			let task = "";
			if (kind === "plan") {
				if (taskGiven) {
					return { error: "kind=plan 的任务号由插件分配（扫全文件取 t-<最大号+1>），不要再传 task——要引用一个已登记的号请用 claim / done / block / dispute / retract。" };
				}
				const next = snapshot.maxTask + 1;
				if (!Number.isSafeInteger(next)) return { error: refusePlan(`已登记的最大号 ${snapshot.maxTask} 加一之后超出安全整数范围`) };
				task = `t-${next}`;
			} else {
				const wanted = typeof taskArg === "string" ? taskArg.trim() : "";
				if (wanted === "") return { error: `非 plan 必须给 task（形如 t-7）——kind=${kind} 说的是「哪一件事」现在的样子。` };
				if (!TASK_ID_RE.test(wanted)) return { error: `task 形状非法（「${wanted}」）——必须是 t-<数字>（形如 t-7）。` };
				if (snapshot.byTask[wanted] === undefined) {
					return { error: `task ${wanted} 从未在本文件登记过（本文件已登记 ${Object.keys(snapshot.byTask).length} 个号）——先用 kind=plan 把它登记出来，不要凭记忆转录 id。` };
				}
				task = wanted;
			}
			if (typeof managedGuard === "function") {
				const guarded = await managedGuard({ snapshot, kind, task, author, text });
				if (guarded !== undefined && guarded !== null && guarded.error !== undefined) return { error: guarded.error };
			}
			if (gateOn) {
				const verdict = ledgerTransitionGate({ kind, task, body: text, rows: snapshot.rows });
				if (!verdict.ok) return { error: verdict.reason };
			}
			const seq = snapshot.maxSeq + 1;
			if (!Number.isSafeInteger(seq)) return { error: `tasks.md 的 seq 超出安全整数范围（${snapshot.maxSeq} + 1）；拒绝写入` };
			const row = tasksRow(seq, at.toISOString(), author, kind, task, text);
			if (!(await recheckLiveText(tasksFile, snapshot.live.text))) {
				return { error: "tasks.md 在写入前发生漂移（被其他进程改写），拒绝写入；请重新读取后重试" };
			}
			try {
				await mkdir(path.dirname(tasksFile), { recursive: true });
				await appendFile(tasksFile, `${row}\n`, "utf8");
			} catch (error) {
				return { error: `tasks.md 写入出错（${describeError(error)}）` };
			}
			return { ok: true, seq, task, path: tasksFile, row };
		});
	} catch (error) {
		if (errorCode(error) === "ELOCKED") return { error: error.message };
		return { error: `tasks.md 写入出错（${describeError(error)}）` };
	}
}
