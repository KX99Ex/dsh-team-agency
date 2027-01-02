// 0.10.2 Step 2b — v2 handoff document store.
//
// New files only:
//   <teamRoot>/reference/handoff-template.md   (AGC: 6 hard evidence sections + optional Notes)
//   <teamRoot>/handoff/handoff-v2.jsonl        (append-only metadata events)
//   <teamRoot>/handoff/handoff-<id>-v<n>.md    (plugin-generated header facts + author AGC body, one per version)
// Legacy handoff-*.md files and old handoff logic are never read or touched.
//
// Template policy (0.10.2 Step 2c): the built-in template is AGC six evidence
// sections Changed / Verified / Not verified / Open questions / Repository /
// Next action (+ optional Notes). ensureHandoffTemplate creates it when absent,
// upgrades the exact built-in 2b template (five mission-style sections) to the
// new one, and NEVER overwrites any other (user-modified/custom) template
// content — it reports `status: "custom-kept"` instead.
//
// Metadata events (strict seq high-water, JSON line per event):
//   submit  { seq, type, handoffId, version, team, role, authorSessionId, submittedAt, digest, fileName }
//   deliver { seq, type, handoffId, version, targetSessionId, targetRole, by, deliveredAt, outcome, mode?, reason? }
//   read    { seq, type, handoffId, version, readerSessionId, ackedAt }
// handoffId is per (team, role) starting at h-1; version starts at 1 and
// increments on each submit for that handoffId. Content files are written
// atomically (tmp + fsync + rename) and verified against meta.digest on read.
// Corrupt metadata or content fails closed with `handoff-corrupt`.

import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { readOptional, stateError, withFileLock } from "../state-io.js";
import { isStrictIsoTimestamp } from "./team-validate.js";

export const HANDOFF_DIRNAME = "handoff";
export const HANDOFF_LOG_FILENAME = "handoff-v2.jsonl";
export const HANDOFF_TEMPLATE_DIR = "reference";
export const HANDOFF_TEMPLATE_FILENAME = "handoff-template.md";
export const HANDOFF_V2_SCHEMA = "dsh-team-agency/handoff-v2";
export const HANDOFF_TYPES = Object.freeze(["submit", "deliver", "read"]);
export const HANDOFF_HARD_SECTIONS = Object.freeze(["Changed", "Verified", "Not verified", "Open questions", "Repository", "Next action"]);
export const HANDOFF_SOFT_SECTIONS = Object.freeze(["Notes"]);
export const HANDOFF_TEMPLATE_MARKER = "dsh-team-agency:handoff-template:agc-v1";

const HANDOFF_ID_RE = /^h-([1-9][0-9]*)$/u;
const HANDOFF_ID_MAX = 1_000_000;
const DIGEST_RE = /^[0-9a-f]{64}$/u;
const FILE_NAME_RE = /^handoff-(h-[1-9][0-9]*)-v([1-9][0-9]*)\.md$/u;

export function handoffDir(teamRoot) {
	return path.join(teamRoot, HANDOFF_DIRNAME);
}

export function handoffLogFile(teamRoot) {
	return path.join(handoffDir(teamRoot), HANDOFF_LOG_FILENAME);
}

export function handoffTemplatePath(teamRoot) {
	return path.join(teamRoot, HANDOFF_TEMPLATE_DIR, HANDOFF_TEMPLATE_FILENAME);
}

/** Built-in 2b template (five mission-style sections); recognized only for in-place upgrade. */
export function legacyHandoffTemplateText() {
	return [
		"# Handoff 模板（v2）",
		"",
		"<!-- 说明：保留以下小节标题；5 个硬节（mission / in-flight / commitments / unknowns / task-and-goal）必须存在且内容非空；",
		"     软节 first-actions / team-map / conventions 可选。提交时 content 全文替换本模板中的占位内容。 -->",
		"",
		"## mission",
		"<!-- 硬节：使命 / 交接目标 -->",
		"",
		"## in-flight",
		"<!-- 硬节：在飞事项与当前状态 -->",
		"",
		"## commitments",
		"<!-- 硬节：承诺 / 截止 / 对外约定 -->",
		"",
		"## unknowns",
		"<!-- 硬节：未知与风险 -->",
		"",
		"## task-and-goal",
		"<!-- 硬节：任务与目标 -->",
		"",
		"## first-actions",
		"<!-- 软节（可选）：接手后第一步 -->",
		"",
		"## team-map",
		"<!-- 软节（可选）：团队/角色地图 -->",
		"",
		"## conventions",
		"<!-- 软节（可选）：约定与偏好 -->",
		"",
	].join("\n");
}

/** Built-in AGC template (Step 2c): six evidence-oriented hard sections + optional Notes. */
export function handoffTemplateText() {
	return [
		`<!-- ${HANDOFF_TEMPLATE_MARKER} -->`,
		"# Handoff 模板（AGC · agent-generated content）",
		"",
		"<!-- 头部事实（team/role/前任现任/时间/version/open tasks）由插件在 submit 时自动生成并写入文档；作者不要手改头部。 -->",
		"<!-- 作者只写以下六项硬节（Changed / Verified / Not verified / Open questions / Repository / Next action）；",
		"     六节必须存在且去除注释后非空；Notes 为可选作者说明。提交时 content 全文替换本模板中的占位内容。 -->",
		"",
		"## Changed",
		"<!-- 硬节：本任内实际改了什么（文件/行为/状态） -->",
		"",
		"## Verified",
		"<!-- 硬节：已实际验证的内容与证据 -->",
		"",
		"## Not verified",
		"<!-- 硬节：未验证/未覆盖的内容与原因 -->",
		"",
		"## Open questions",
		"<!-- 硬节：未决问题/待确认事项 -->",
		"",
		"## Repository",
		"<!-- 硬节：仓库/路径/分支/提交等定位事实 -->",
		"",
		"## Next action",
		"<!-- 硬节：接任者下一步要做什么 -->",
		"",
		"## Notes",
		"<!-- 可选：作者说明/备注 -->",
		"",
	].join("\n");
}

function normalizeTemplateText(text) {
	// Only normalize line endings; never trim/alter content. An old template with
	// extra leading/trailing whitespace or any edit is NOT the built-in template
	// and must be treated as custom-kept (no overwrite).
	return String(text).replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

/**
 * Ensure <teamRoot>/reference/handoff-template.md:
 *   - absent  -> create the AGC template ({created:true,status:"created"})
 *   - current -> leave as is ({status:"current"})
 *   - byte-exact built-in 2b template (line endings normalized only; no trim) -> upgrade to AGC ({updated:true,status:"upgraded"})
 *   - anything else (user-modified/custom content) -> NEVER overwrite
 *     ({status:"custom-kept"}); submit result surfaces this explicitly.
 */
export function ensureHandoffTemplate(teamRoot) {
	const file = handoffTemplatePath(teamRoot);
	const next = handoffTemplateText();
	if (existsSync(file)) {
		let existing;
		try {
			existing = readFileSync(file, "utf8");
		} catch (error) {
			throw stateError("handoff-store-error", `无法读取已有模板 ${file}：${error?.message ?? error}`);
		}
		const normalized = normalizeTemplateText(existing);
		if (normalized === normalizeTemplateText(next)) return { path: file, created: false, updated: false, status: "current" };
		if (normalized === normalizeTemplateText(legacyHandoffTemplateText())) {
			const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
			try {
				writeFileSync(tmp, next, { encoding: "utf8", mode: 0o600 });
				renameSync(tmp, file);
			} catch (error) {
				try { unlinkSync(tmp); } catch { /* best effort */ }
				throw error;
			}
			return { path: file, created: false, updated: true, status: "upgraded", previous: "2b-five-section-template" };
		}
		return { path: file, created: false, updated: false, status: "custom-kept" };
	}
	mkdirSync(path.dirname(file), { recursive: true });
	try {
		writeFileSync(file, next, { encoding: "utf8", flag: "wx", mode: 0o600 });
		return { path: file, created: true, updated: false, status: "created" };
	} catch (error) {
		if (error?.code === "EEXIST") return { path: file, created: false, updated: false, status: "current" };
		throw error;
	}
}

/**
 * Compose the stored handoff document: plugin-generated header facts (never
 * hand-written by the author) + the author's AGC body. The digest covers this
 * whole stored document.
 */
export function buildHandoffDocument({ facts, content }) {
	const tasks = Array.isArray(facts?.openTasks) ? facts.openTasks : [];
	const openTasksText = tasks.length === 0
		? "（无）"
		: tasks.map((task) => `${task.taskId} ${task.assigneeRole}（${task.assigneeSessionId}）since ${task.startedAt}`).join("；");
	const previous = facts?.previous === null || facts?.previous === undefined || facts.previous === "" ? "（无）" : facts.previous;
	const next = facts?.next === null || facts?.next === undefined || facts.next === "" ? "（由 coordinator 在 deliver 时指定）" : facts.next;
	const header = [
		"<!-- 头部事实由插件生成（team/role/前任现任/时间/version/open tasks 来自 roster 与 task store），作者不要手改。 -->",
		`# Handoff ${facts.handoffId} · v${facts.version}`,
		"",
		`- Team: ${facts.team}（id ${facts.teamId}）`,
		`- Role: ${facts.role}`,
		`- Previous: ${previous}`,
		`- Current (author): ${facts.current}`,
		`- Next: ${next}`,
		`- Submitted at: ${facts.submittedAt}`,
		`- Version: ${facts.version}`,
		`- Open tasks: ${openTasksText}`,
		"",
		"---",
		"",
	].join("\n");
	const body = typeof content === "string" ? content : "";
	return `${header}${body}`;
}

export function emptyHandoffState() {
	return { schema: HANDOFF_V2_SCHEMA, handoffs: [], events: [], nextHandoffNumber: 1 };
}

function corrupt(message) {
	return stateError("handoff-corrupt", `handoff-v2 损坏：${message}`);
}

function isNonEmptyString(value) {
	return typeof value === "string" && value !== "";
}

function isIso(value) {
	return isStrictIsoTimestamp(value);
}

function assertExactKeys(obj, allowed, where) {
	for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw corrupt(`${where} 含未知字段 ${key}`);
}

function clone(value) {
	return structuredClone(value);
}

function ensureHandoff(state, handoffId, where) {
	if (!isNonEmptyString(handoffId) || !HANDOFF_ID_RE.test(handoffId)) throw corrupt(`${where} handoffId 非法`);
	const handoff = state.handoffs.find((entry) => entry.handoffId === handoffId);
	if (handoff === undefined) throw corrupt(`${where} 引用未知 handoff ${handoffId}`);
	return handoff;
}

function applyEvent(state, event) {
	if (event === null || typeof event !== "object" || Array.isArray(event)) throw corrupt("事件不是对象");
	const expectedSeq = state.events.length + 1;
	if (!Number.isInteger(event.seq) || event.seq !== expectedSeq) throw corrupt(`事件 seq 必须是 ${expectedSeq}（实际 ${String(event.seq)}）`);
	if (!HANDOFF_TYPES.includes(event.type)) throw corrupt(`未知事件类型：${String(event.type)}`);
	const where = `seq ${event.seq}（${event.type}）`;
	if (event.type === "submit") {
		assertExactKeys(event, ["seq", "type", "handoffId", "version", "teamId", "team", "role", "authorSessionId", "submittedAt", "digest", "fileName"], where);
		if (!isNonEmptyString(event.handoffId) || !HANDOFF_ID_RE.test(event.handoffId)) throw corrupt(`${where} handoffId 非法`);
		const number = Number(HANDOFF_ID_RE.exec(event.handoffId)[1]);
		if (!Number.isSafeInteger(number) || number > HANDOFF_ID_MAX) throw corrupt(`${where} handoffId 超出范围`);
		if (!Number.isInteger(event.version) || event.version < 1) throw corrupt(`${where} version 非法`);
		for (const [key, value] of [["teamId", event.teamId], ["team", event.team], ["role", event.role], ["authorSessionId", event.authorSessionId]]) {
			if (!isNonEmptyString(value)) throw corrupt(`${where} ${key} 缺失或非法`);
		}
		if (!isIso(event.submittedAt)) throw corrupt(`${where} submittedAt 不是有效时间`);
		if (typeof event.digest !== "string" || !DIGEST_RE.test(event.digest)) throw corrupt(`${where} digest 必须是 sha256 hex`);
		const expectedFile = `handoff-${event.handoffId}-v${event.version}.md`;
		if (event.fileName !== expectedFile) throw corrupt(`${where} fileName 与 handoffId/version 不一致`);
		const match = FILE_NAME_RE.exec(event.fileName);
		if (match === null || match[1] !== event.handoffId || Number(match[2]) !== event.version) throw corrupt(`${where} fileName 非法`);
		const existing = state.handoffs.find((entry) => entry.handoffId === event.handoffId);
		if (existing === undefined) {
			if (number !== state.nextHandoffNumber) throw corrupt(`${where} 新 handoffId 必须是 h-${state.nextHandoffNumber}（从 1 起连续）`);
			if (event.version !== 1) throw corrupt(`${where} 新 handoff 的 version 必须从 1 开始`);
			const handoff = {
				handoffId: event.handoffId, teamId: event.teamId, team: event.team, role: event.role, latestVersion: 1,
				versions: [{ version: 1, authorSessionId: event.authorSessionId, submittedAt: event.submittedAt, digest: event.digest, fileName: event.fileName }],
				deliveries: [], acks: [],
			};
			state.handoffs.push(handoff);
			state.nextHandoffNumber = number + 1;
		} else {
			if (existing.teamId !== event.teamId || existing.team !== event.team || existing.role !== event.role) throw corrupt(`${where} 同一 handoffId 的 teamId/team/role 不可变`);
			if (event.version !== existing.latestVersion + 1) throw corrupt(`${where} version 必须递增（期望 ${existing.latestVersion + 1}）`);
			existing.latestVersion = event.version;
			existing.versions.push({ version: event.version, authorSessionId: event.authorSessionId, submittedAt: event.submittedAt, digest: event.digest, fileName: event.fileName });
		}
		state.events.push(clone(event));
		return;
	}
	if (event.type === "deliver") {
		assertExactKeys(event, ["seq", "type", "handoffId", "teamId", "version", "targetSessionId", "targetRole", "by", "deliveredAt", "outcome", "mode", "reason"], where);
		const handoff = ensureHandoff(state, event.handoffId, where);
		if (!isNonEmptyString(event.teamId) || event.teamId !== handoff.teamId) throw corrupt(`${where} teamId 必须等于 handoff 所属 teamId`);
		if (!Number.isInteger(event.version) || !handoff.versions.some((entry) => entry.version === event.version)) throw corrupt(`${where} 引用不存在的版本 ${String(event.version)}`);
		for (const [key, value] of [["targetSessionId", event.targetSessionId], ["targetRole", event.targetRole], ["by", event.by]]) {
			if (!isNonEmptyString(value)) throw corrupt(`${where} ${key} 缺失或非法`);
		}
		if (!isIso(event.deliveredAt)) throw corrupt(`${where} deliveredAt 不是有效时间`);
		if (!["delivered", "refused"].includes(event.outcome)) throw corrupt(`${where} outcome 非法`);
		if (event.outcome === "delivered" && event.mode !== undefined && !["steer", "followup"].includes(event.mode)) throw corrupt(`${where} mode 非法`);
		if (event.outcome === "refused" && !isNonEmptyString(event.reason)) throw corrupt(`${where} refused 缺少 reason`);
		for (const key of ["mode", "reason"]) if (event[key] !== undefined && typeof event[key] !== "string") throw corrupt(`${where} ${key} 不是字符串`);
		handoff.deliveries.push({
			version: event.version, targetSessionId: event.targetSessionId, targetRole: event.targetRole, by: event.by, deliveredAt: event.deliveredAt,
			outcome: event.outcome, ...(event.mode === undefined ? {} : { mode: event.mode }), ...(event.reason === undefined ? {} : { reason: event.reason }),
		});
		state.events.push(clone(event));
		return;
	}
	if (event.type === "read") {
		assertExactKeys(event, ["seq", "type", "handoffId", "teamId", "version", "readerSessionId", "ackedAt"], where);
		const handoff = ensureHandoff(state, event.handoffId, where);
		if (!isNonEmptyString(event.teamId) || event.teamId !== handoff.teamId) throw corrupt(`${where} teamId 必须等于 handoff 所属 teamId`);
		if (!Number.isInteger(event.version) || !handoff.versions.some((entry) => entry.version === event.version)) throw corrupt(`${where} 引用不存在的版本 ${String(event.version)}`);
		if (!isNonEmptyString(event.readerSessionId)) throw corrupt(`${where} readerSessionId 缺失`);
		if (!isIso(event.ackedAt)) throw corrupt(`${where} ackedAt 不是有效时间`);
		handoff.acks.push({ version: event.version, readerSessionId: event.readerSessionId, ackedAt: event.ackedAt });
		state.events.push(clone(event));
		return;
	}
}

export function parseHandoffEvents(text) {
	const state = emptyHandoffState();
	if (typeof text !== "string") throw corrupt("内容不是字符串");
	if (text === "") return state;
	if (!text.endsWith("\n")) throw corrupt("文件缺少末尾换行（可能被截断）");
	const lines = text.slice(0, -1).split("\n");
	for (let i = 0; i < lines.length; i += 1) {
		const line = lines[i];
		if (line === "") throw corrupt(`第 ${i + 1} 行为空行`);
		let event;
		try {
			event = JSON.parse(line);
		} catch (error) {
			throw corrupt(`第 ${i + 1} 行 JSON 解析失败：${error?.message ?? error}`);
		}
		applyEvent(state, event);
	}
	return state;
}

// Atomic append: build the complete next log (previous content + one event line)
// in a temp file, fsync it, then atomically rename over the log. Either the old
// log prefix remains untouched or the complete event is committed — a failure
// during write/fsync/rename never leaves a half-appended line, so the caller can
// safely treat emit failure as "event not committed" and clean up its new
// content file. (The fsync hook is injectable for failure-path tests.)
function appendLineSync(file, event, io = {}) {
	const write = typeof io.write === "function" ? io.write : writeSync;
	const fsync = typeof io.fsync === "function" ? io.fsync : fsyncSync;
	const close = typeof io.close === "function" ? io.close : closeSync;
	const rename = typeof io.rename === "function" ? io.rename : renameSync;
	const line = `${JSON.stringify(event)}\n`;
	const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
	const next = existing + line;
	const buf = Buffer.from(next, "utf8");
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	const fd = openSync(tmp, "wx", 0o600);
	try {
		try {
			// fs.writeSync may return a SHORT write without throwing. Never treat that
			// as success: verify the full byte count, else reject and let the catch
			// remove the temp file (original log stays untouched).
			const written = write(fd, buf, 0, buf.length);
			if (written !== buf.length) {
				throw stateError("short-write", `handoff 日志写入不完整：期望 ${buf.length} 字节，实际 ${String(written)} 字节（short write）；拒绝提交`);
			}
			fsync(fd);
		} finally {
			close(fd);
		}
		rename(tmp, file);
	} catch (error) {
		try { unlinkSync(tmp); } catch { /* best effort: temp file only */ }
		throw error;
	}
}

function isoNow(now) {
	const value = typeof now === "function" ? now() : now;
	const date = value instanceof Date ? value : new Date(value ?? Date.now());
	if (Number.isNaN(date.getTime())) throw stateError("invalid-clock", "时钟返回了无效时间");
	return date.toISOString();
}

export function createHandoffStore(options = {}) {
	const lockTimeoutMs = typeof options.lockTimeoutMs === "number" && options.lockTimeoutMs > 0 ? options.lockTimeoutMs : 10000;
	const now = options.now ?? (() => Date.now());
	const logIo = {
		write: typeof options.writeSync === "function" ? options.writeSync : writeSync,
		fsync: typeof options.fsyncSync === "function" ? options.fsyncSync : fsyncSync,
		close: typeof options.closeSync === "function" ? options.closeSync : closeSync,
		rename: typeof options.renameSync === "function" ? options.renameSync : renameSync,
	};
	const contentIo = {
		write: typeof options.contentWriteSync === "function" ? options.contentWriteSync : writeSync,
		fsync: typeof options.contentFsyncSync === "function" ? options.contentFsyncSync : fsyncSync,
		close: typeof options.contentCloseSync === "function" ? options.contentCloseSync : closeSync,
		rename: typeof options.contentRenameSync === "function" ? options.contentRenameSync : renameSync,
	};
	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	function readState(teamRoot) {
		const file = handoffLogFile(teamRoot);
		const raw = readOptional(file);
		if (raw === null) return emptyHandoffState();
		return parseHandoffEvents(raw);
	}

	async function withRetryLock(teamRoot, work) {
		mkdirSync(handoffDir(teamRoot), { recursive: true });
		const file = handoffLogFile(teamRoot);
		const deadline = Date.now() + lockTimeoutMs;
		for (;;) {
			try {
				return await withFileLock(file, work);
			} catch (error) {
				if (error?.code !== "busy" || Date.now() >= deadline) throw error;
				await sleep(5);
			}
		}
	}

	async function update(teamRoot, mutator) {
		const file = handoffLogFile(teamRoot);
		return withRetryLock(teamRoot, async () => {
			const state = readState(teamRoot);
			const ctx = {
				state,
				nowIso: () => isoNow(now),
				emit(fields) {
					const event = { seq: ctx.state.events.length + 1, ...fields };
					const next = clone(ctx.state);
					applyEvent(next, event);
					appendLineSync(file, event, logIo);
					ctx.state.schema = next.schema;
					ctx.state.handoffs = next.handoffs;
					ctx.state.events = next.events;
					ctx.state.nextHandoffNumber = next.nextHandoffNumber;
					return event;
				},
			};
			return mutator(ctx);
		});
	}

	async function withLockedState(teamRoot, work) {
		return withRetryLock(teamRoot, async () => work(readState(teamRoot)));
	}

	/** Atomic content file write inside <teamRoot>/handoff/; fileName is validated by caller/parser. */
	function writeContent(teamRoot, fileName, content) {
		if (typeof fileName !== "string" || FILE_NAME_RE.test(fileName) === false) throw stateError("handoff-corrupt", `非法 handoff 文件名：${String(fileName)}`);
		const dir = handoffDir(teamRoot);
		mkdirSync(dir, { recursive: true });
		const target = path.join(dir, fileName);
		const exists = (file) => {
			try { lstatSync(file); return true; } catch (error) { if (error?.code === "ENOENT") return false; throw error; }
		};
		// no-clobber: a same-name file that is not registered in the log may be a
		// leftover/legacy orphan. Never overwrite it (and never let the failure
		// cleanup delete it); reject explicitly with zero writes.
		if (exists(target)) throw stateError("handoff-content-exists", `目标内容文件已存在（未登记/遗留文件）：${fileName}；no-clobber 拒绝覆盖或删除，请人工核对后处理。`);
		const tmp = `${target}.tmp-${process.pid}-${randomUUID()}`;
		const buf = Buffer.from(content, "utf8");
		const fd = openSync(tmp, "wx", 0o600);
		try {
			try {
				// Same short-write contract as the log: a normal return with fewer
				// bytes than the UTF-8 buffer must NEVER be promoted to the final
				// content file (it would truncate the document and later read as
				// handoff-corrupt). Reject, clean the temp file, keep originals.
				const written = contentIo.write(fd, buf, 0, buf.length);
				if (written !== buf.length) {
					throw stateError("short-write", `handoff 内容写入不完整：期望 ${buf.length} 字节，实际 ${String(written)} 字节（short write）；拒绝提交`);
				}
				contentIo.fsync(fd);
			} finally {
				contentIo.close(fd);
			}
			// Re-check immediately before rename (defensive against concurrent creation;
			// our own writers serialize on the handoff log lock). Only a file created by
			// this call may be renamed/unlinked by the caller's failure cleanup.
			if (exists(target)) throw stateError("handoff-content-exists", `目标内容文件在写入期间已存在（未登记/遗留文件）：${fileName}；no-clobber 拒绝覆盖或删除。`);
			contentIo.rename(tmp, target);
		} catch (error) {
			try { unlinkSync(tmp); } catch { /* best effort */ }
			throw error;
		}
		return target;
	}

	/** Read content and verify sha256 digest against metadata; missing/mismatch fails closed. */
	function readContent(teamRoot, meta) {
		const file = path.join(handoffDir(teamRoot), meta.fileName);
		let content;
		try {
			content = readFileSync(file, "utf8");
		} catch (error) {
			throw stateError("handoff-corrupt", `handoff 内容文件不可读（${meta.fileName}）：${error?.code ?? error?.message ?? error}`);
		}
		const digest = createHash("sha256").update(content, "utf8").digest("hex");
		if (digest !== meta.digest) throw stateError("handoff-corrupt", `handoff 内容与元数据摘要不一致（${meta.fileName}）`);
		return content;
	}

	return { readState, withLockedState, update, writeContent, readContent, ensureTemplate: ensureHandoffTemplate, nowIso: () => isoNow(now) };
}
