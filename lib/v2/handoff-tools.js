// 0.10.2 Step 2b/2c — v2 team_agency_handoff (submit / deliver / read), AGC.
//
// Flow: old member submits (must be the current incumbent of team/role; content
// must contain the 6 AGC evidence sections Changed / Verified / Not verified /
// Open questions / Repository / Next action, each present and non-empty after
// stripping HTML comments; optional Notes section / `notes` argument). The
// plugin writes the HEADER FACTS (team/role/previous/current/time/version/open
// tasks, from roster + task store) into the stored document itself; the author
// only writes the AGC body. -> coordinator delivers (binds the
// latest version to a targetSessionId or a role's current incumbent and
// notifies via the v2 delivery layer) -> the bound target reads (only the bound
// target may read; coordinator is denied unless also bound as the target) and
// gets the full doc content (plugin header facts + AGC body) + metadata; each read records an ack (bound version +
// time). The read gate is soft: it only records the version the target read; it
// is not a hard work gate and never blocks other tools.
//
// submit for the same (team, role) keeps the same handoffId and bumps version;
// old content files are retained. deliver re-binds the latest version.
// Metadata is append-only handoff/handoff-v2.jsonl; content files are atomically
// written and verified by sha256; corrupt metadata/content fails closed.

import { createHash } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import {
	ensureHandoffTemplate, handoffTemplatePath, buildHandoffDocument, HANDOFF_HARD_SECTIONS, HANDOFF_SOFT_SECTIONS,
} from "./handoff-store.js";

function fail(code, message, extra = {}) {
	return { ok: false, error: { code, message }, ...extra };
}

const HARD = [...HANDOFF_HARD_SECTIONS];
const SOFT = [...HANDOFF_SOFT_SECTIONS];
function normalizeHeading(raw) {
	return raw.trim().toLowerCase().replace(/\s+/gu, "-");
}
const CANONICAL_BY_NORM = new Map();
for (const name of [...HARD, ...SOFT]) CANONICAL_BY_NORM.set(normalizeHeading(name), name);
// Optional Notes aliases (author notes section).
for (const alias of ["notes", "author-notes", "作者说明", "备注"]) {
	if (!CANONICAL_BY_NORM.has(alias)) CANONICAL_BY_NORM.set(alias, "Notes");
}
const HEADING_RE = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u;
const HANDOFF_ID_RE = /^h-[1-9][0-9]*$/u;

function stripComments(text) {
	return text.replace(/<!--[\s\S]*?-->/gu, "");
}

/** Parse markdown sections and validate the 6 AGC hard sections (present + non-empty). */
export function parseHandoffSections(content) {
	if (typeof content !== "string") return { ok: false, error: "content 必须是字符串", missing: HARD, empty: [], sections: {} };
	const cleaned = stripComments(content);
	const buckets = new Map();
	let current = null;
	for (const line of cleaned.split(/\r?\n/u)) {
		const match = HEADING_RE.exec(line);
		if (match !== null) {
			const rawName = normalizeHeading(match[1]);
			const canonical = CANONICAL_BY_NORM.get(rawName);
			if (canonical !== undefined) {
				current = canonical;
				if (!buckets.has(current)) buckets.set(current, []);
				continue;
			}
		}
		if (current !== null) buckets.get(current).push(line);
	}
	const sections = {};
	for (const [name, lines] of buckets) sections[name] = lines.join("\n").trim();
	const missing = HARD.filter((name) => !(name in sections));
	const empty = HARD.filter((name) => name in sections && sections[name] === "");
	return {
		ok: missing.length === 0 && empty.length === 0,
		sections, missing, empty,
		softPresent: SOFT.filter((name) => name in sections && sections[name] !== ""),
	};
}

function validateArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "handoff 参数必须是对象。" } };
	const action = args.action;
	if (!["submit", "deliver", "read"].includes(action)) return { error: { code: "invalid-action", message: "action 必须是 submit / deliver / read 之一。" } };
	const allowed = {
		submit: new Set(["action", "team", "role", "content", "notes"]),
		deliver: new Set(["action", "team", "handoffId", "targetSessionId", "targetRole"]),
		read: new Set(["action", "team", "handoffId"]),
	};
	const unknown = Object.keys(args).filter((key) => !allowed[action].has(key));
	if (unknown.length > 0) return { error: { code: "invalid-args", message: `handoff action=${action} 不接受字段：${unknown.join("、")}。` } };
	if (typeof args.team !== "string" || args.team.trim() === "") return { error: { code: "invalid-args", message: "handoff 需要 team（团队名）。" } };
	const team = args.team.trim();
	if (action === "submit") {
		if (typeof args.role !== "string" || args.role.trim() === "") return { error: { code: "invalid-args", message: "submit 需要 role（提交者角色名）。" } };
		if (typeof args.content !== "string" || args.content.trim() === "") return { error: { code: "invalid-args", message: "submit 需要非空 content 交接全文。" } };
		if (args.notes !== undefined && typeof args.notes !== "string") return { error: { code: "invalid-args", message: "submit 的 notes 若给出必须是字符串。" } };
		return { value: { action, team, role: args.role.trim(), content: args.content, ...(args.notes === undefined ? {} : { notes: args.notes }) } };
	}
	if (typeof args.handoffId !== "string" || args.handoffId.trim() === "") return { error: { code: "invalid-args", message: `${action} 需要 handoffId（如 h-1）。` } };
	const handoffId = args.handoffId.trim();
	if (!HANDOFF_ID_RE.test(handoffId)) return { error: { code: "invalid-args", message: "handoffId 必须形如 h-1、h-2。" } };
	if (action === "read") return { value: { action, team, handoffId } };
	const hasTargetRole = args.targetRole !== undefined;
	const hasTargetSession = args.targetSessionId !== undefined;
	if (!hasTargetRole && !hasTargetSession) return { error: { code: "invalid-args", message: "deliver 需要 targetSessionId 或 targetRole 之一。" } };
	if (hasTargetRole && (typeof args.targetRole !== "string" || args.targetRole.trim() === "")) return { error: { code: "invalid-args", message: "targetRole 必须是非空角色名字符串。" } };
	if (hasTargetSession && (typeof args.targetSessionId !== "string" || args.targetSessionId.trim() === "")) return { error: { code: "invalid-args", message: "targetSessionId 必须是非空会话 id 字符串。" } };
	return {
		value: {
			action, team, handoffId,
			...(hasTargetRole ? { targetRole: args.targetRole.trim() } : {}),
			...(hasTargetSession ? { targetSessionId: args.targetSessionId.trim() } : {}),
		},
	};
}

function isCoordinator(team, caller) {
	return team.roles.some((role) => role.role === "coordinator" && role.current === caller);
}

function findHandoff(state, team, handoffId) {
	const handoff = state.handoffs.find((entry) => entry.handoffId === handoffId);
	if (handoff === undefined || handoff.teamId !== team.id || handoff.team !== team.name) return null;
	return handoff;
}

function clone(value) {
	return structuredClone(value);
}

async function deliverHandoffNotice({ core, delivery, team, targetRole, targetSessionId, senderId, text, signal }) {
	let live;
	try {
		live = await delivery.ensureLive(targetSessionId, { signal });
	} catch (error) {
		live = { ok: false, reason: "resume-failed", detail: String(error?.message ?? error) };
	}
	if (live?.ok !== true) return { status: "refused", reason: live?.reason ?? "resume-failed", detail: live?.detail ?? "目标会话不可唤醒" };
	const actualId = live.agent?.id ?? live.agent?.session?.header?.id ?? live.agent?.session?.id;
	if (actualId !== targetSessionId) return { status: "refused", reason: "resume-id-mismatch", detail: `恢复后实际 id=${String(actualId)}（预期 ${targetSessionId}）` };
	let fresh;
	try {
		fresh = await core.getTeam(team.id);
	} catch (error) {
		return { status: "refused", reason: error?.code ?? "store-error", detail: `复核团队失败：${error?.message ?? error}` };
	}
	if (fresh === null || fresh === undefined) return { status: "refused", reason: "team-changed", detail: "团队已被删除" };
	const seat = fresh.roles.find((entry) => entry.role === targetRole);
	if (seat === undefined || seat.current !== targetSessionId) return { status: "refused", reason: "target-changed", detail: `目标角色 ${targetRole} 现任已变化` };
	const outcome = delivery.enqueue(live.agent, { senderId, text, kind: "team", teamName: fresh.name, fromRole: "coordinator" });
	if (outcome.status === "delivered") return { status: "delivered", mode: outcome.mode };
	return { status: "refused", reason: outcome.reason ?? "enqueue-failed", detail: outcome.detail };
}

/** Re-check that the deliver target is STILL the current incumbent of targetRole (identity, not just reachability). */
async function targetIdentityNow({ core, teamId, targetRole, targetSessionId }) {
	let fresh;
	try {
		fresh = await core.getTeam(teamId);
	} catch (error) {
		return { ok: false, reason: error?.code ?? "store-error", detail: `复核目标身份读取团队失败：${error?.message ?? error}` };
	}
	if (fresh === null || fresh === undefined) return { ok: false, reason: "team-changed", detail: "团队已被删除" };
	const seat = fresh.roles.find((role) => role.role === targetRole);
	if (seat === undefined || seat.current !== targetSessionId) return { ok: false, reason: "target-changed", detail: `目标角色 ${targetRole} 现任已变化` };
	return { ok: true, team: fresh };
}

/** Execute team_agency_handoff. Returns structured {ok, action, ...}. */
export async function runHandoffAction({ core, handoffStore, taskStore, delivery, args, caller, signal } = {}) {
	const validated = validateArgs(args);
	if (validated.error !== undefined) return { ok: false, action: args?.action, ...fail(validated.error.code, validated.error.message) };
	const input = validated.value;
	if (typeof caller !== "string" || caller.trim() === "") return { ok: false, action: input.action, ...fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。") };
	if (core === undefined || typeof core.listTeams !== "function" || typeof core.getTeam !== "function") return { ok: false, action: input.action, ...fail("unsupported", "团队核心未注入。") };
	if (handoffStore === undefined) return { ok: false, action: input.action, ...fail("unsupported", "handoff 存储未注入。") };
	let teams;
	try {
		teams = await core.listTeams();
	} catch (error) {
		return { ok: false, action: input.action, ...fail(error?.code ?? "store-error", `读取团队存储失败：${error?.message ?? error}`) };
	}
	const team = teams.find((entry) => entry.name === input.team);
	if (team === undefined) return { ok: false, action: input.action, ...fail("team-not-found", `团队不存在：${input.team}`) };
	try {
		if (input.action === "submit") return await submitHandoff({ core, handoffStore, taskStore, team, input, caller });
		if (input.action === "deliver") return await deliverHandoff({ core, handoffStore, delivery, team, input, caller, signal });
		return await readHandoff({ core, handoffStore, team, input, caller });
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "error";
		return { ok: false, action: input.action, ...fail(code, String(error?.message ?? error)) };
	}
}

async function submitHandoff({ core, handoffStore, taskStore, team, input, caller }) {
	const preSeat = team.roles.find((role) => role.role === input.role);
	if (preSeat === undefined) return fail("role-not-found", `团队 ${team.name} 不存在角色 ${input.role}。`);
	if (preSeat.current !== caller) return fail("not-role-incumbent", `只有角色 ${input.role} 的现任成员可以 submit handoff（调用者 ${caller}，现任 ${preSeat.current ?? "vacant"}）。`);
	const parsed = parseHandoffSections(input.content);
	if (!parsed.ok) {
		return fail("invalid-handoff", `交接内容缺少硬节或硬节为空：缺失 [${parsed.missing.join("、") || "无"}]，空 [${parsed.empty.join("、") || "无"}]；AGC 六项硬节（${HARD.join(" / ")}）必须存在且内容非空。`, { missing: parsed.missing, empty: parsed.empty });
	}
	if (taskStore === undefined || taskStore === null || typeof taskStore.listOpen !== "function") {
		return fail("unsupported", "任务存储未注入：无法从 task store 读取 open tasks 生成 handoff 头部事实。");
	}
	// Optional author notes argument -> appended as a Notes section of the body.
	let authorBody = input.content;
	const notes = typeof input.notes === "string" ? input.notes.trim() : "";
	if (notes !== "") authorBody = `${authorBody}\n\n## Notes\n${notes}`;
	let submitted;
	try {
		// All header facts (incumbent, previous, open tasks) are re-read INSIDE the
		// handoff log lock, immediately before writing the content file and the
		// submit event. Waiting for the lock must not freeze stale roster/task facts:
		// if the author lost the role meanwhile, reject with zero content/log/template
		// writes; otherwise the header uses the fresh values.
		submitted = await handoffStore.update(team.teamRoot, async (ctx) => {
			let fresh;
			try {
				fresh = await core.getTeam(team.id);
			} catch (error) {
				throw error;
			}
			if (fresh === null || fresh === undefined) throw Object.assign(new Error(`团队不存在：${team.name}`), { code: "team-not-found" });
			const seat = fresh.roles.find((role) => role.role === input.role);
			if (seat === undefined) throw Object.assign(new Error(`团队 ${fresh.name} 不存在角色 ${input.role}。`), { code: "role-not-found" });
			if (seat.current !== caller) {
				throw Object.assign(new Error(`只有角色 ${input.role} 的现任成员可以 submit handoff（调用者 ${caller}，锁内重读现任 ${seat.current ?? "vacant"}；角色已变更，拒绝提交，零写入）。`), { code: "not-role-incumbent" });
			}
			let openTasks;
			try {
				openTasks = taskStore.listOpen(fresh);
			} catch (error) {
				throw error;
			}
			if (!Array.isArray(openTasks)) throw Object.assign(new Error("生成 handoff 头部事实失败：taskStore.listOpen 返回非数组。"), { code: "task-store-error" });
			// Previous incumbent: the last term of a session other than the author (fresh roster).
			let previous = null;
			for (let i = seat.history.length - 1; i >= 0; i -= 1) {
				const term = seat.history[i];
				if (term?.session !== caller) {
					previous = `${term.session}（任期至 ${term.until ?? "?"}）`;
					break;
				}
			}
			const existing = ctx.state.handoffs.find((entry) => entry.teamId === fresh.id && entry.team === fresh.name && entry.role === input.role);
			const handoffId = existing === undefined ? `h-${ctx.state.nextHandoffNumber}` : existing.handoffId;
			const version = existing === undefined ? 1 : existing.latestVersion + 1;
			const fileName = `handoff-${handoffId}-v${version}.md`;
			const submittedAt = ctx.nowIso();
			const facts = {
				handoffId, version, team: fresh.name, teamId: fresh.id, role: input.role,
				previous, current: caller, next: null, submittedAt,
				openTasks: openTasks.map((task) => ({
					taskId: task.taskId, assigneeRole: task.assigneeRole, assigneeSessionId: task.assigneeSessionId, startedAt: task.startedAt,
				})),
			};
			// Header facts are generated by the plugin and precede the author's AGC body.
			const document = buildHandoffDocument({ facts, content: authorBody });
			const digest = createHash("sha256").update(document, "utf8").digest("hex");
			const contentFile = handoffStore.writeContent(fresh.teamRoot, fileName, document);
			try {
				ctx.emit({ type: "submit", handoffId, version, teamId: fresh.id, team: fresh.name, role: input.role, authorSessionId: caller, submittedAt, digest, fileName });
			} catch (error) {
				// Log append failed: remove the content file only when it is still exactly
				// the document created by this attempt (writeContent no-clobber guarantees
				// the target was absent at rename time; the content check guards against
				// anything that replaced it afterwards). Never delete a pre-existing or
				// foreign file. The failed submit did not advance the log/version numbers;
				// the next submit reuses them.
				try {
					if (readFileSync(contentFile, "utf8") === document) unlinkSync(contentFile);
				} catch { /* best effort cleanup: leave anything uncertain in place */ }
				throw error;
			}
			// Template refresh happens only AFTER the log append succeeded (durable),
			// so corrupt-log / append-failure paths leave the template completely
			// untouched (zero side effects). The handoff itself is already durable at
			// this point; a template refresh error is reported as a warning instead of
			// failing the submit.
			let template;
			try {
				template = ensureHandoffTemplate(fresh.teamRoot);
			} catch (error) {
				template = {
					path: handoffTemplatePath(fresh.teamRoot), created: false, updated: false, status: "error",
					error: String(error?.message ?? error),
				};
			}
			return { handoffId, version, fileName, submittedAt, digest, facts, document, template };
		});
	} catch (error) {
		return fail(error?.code ?? "handoff-store-error", String(error?.message ?? error));
	}
	const template = submitted.template;
	const templateNote = template.status === "upgraded"
		? "检测到旧内置模板，已升级为 AGC 模板"
		: template.status === "custom-kept"
			? "检测到自定义/已修改的模板，未覆盖（请按 AGC 六项硬节格式提交）"
			: template.status === "error"
				? `模板刷新失败（不影响已提交 handoff）：${template.error ?? "未知错误"}`
			: template.status === "created" || template.status === "current"
				? `模板状态：${template.status}`
				: "模板未变更";
	return {
		ok: true, action: "submit", team: team.name, role: input.role,
		handoffId: submitted.handoffId, version: submitted.version, digest: submitted.digest, fileName: submitted.fileName,
		submittedAt: submitted.submittedAt, facts: submitted.facts, softPresent: parsed.softPresent,
		templatePath: template.path, templateStatus: template.status, templateUpdated: template.updated === true, templateNote,
		...(template.status === "custom-kept" ? { warning: "自定义/已修改的 handoff-template.md 未覆盖（保持原样）；提交仍按 AGC 六项硬节校验。" } : {}),
		...(template.status === "error" ? { warning: `handoff 已提交，但模板刷新失败：${template.error ?? "未知错误"}` } : {}),
		message: `handoff 已提交（AGC）：${submitted.handoffId} 版本 v${submitted.version}（团队 ${team.name} · 角色 ${input.role}）；digest=${submitted.digest}；头部事实（team/role/前任现任/时间/version/open tasks）已由插件生成写入文档（提交锁内重读）；模板：${template.path}（${templateNote}）；可选 Notes：${parsed.softPresent.join("、") || "（无）"}。等待 coordinator deliver。`,
	};
}
async function deliverHandoff({ core, handoffStore, delivery, team, input, caller, signal }) {
	if (!isCoordinator(team, caller)) return fail("not-coordinator", `只有团队 ${team.name} 的现任 coordinator 可以 deliver handoff。`);
	const state = await handoffStore.withLockedState(team.teamRoot, (current) => current);
	const handoff = findHandoff(state, team, input.handoffId);
	if (handoff === null) return fail("handoff-not-found", `handoff 不存在：${input.handoffId}`);
	const version = handoff.latestVersion;
	let targetRole;
	let targetSessionId;
	if (input.targetRole !== undefined) {
		const seat = team.roles.find((role) => role.role === input.targetRole);
		if (seat === undefined) return fail("role-not-found", `目标角色不存在：${input.targetRole}`);
		if (typeof seat.current !== "string" || seat.current === "") return fail("role-vacant", `目标角色 ${input.targetRole} 当前空缺，不能交付`);
		targetRole = seat.role;
		targetSessionId = seat.current;
		if (input.targetSessionId !== undefined && input.targetSessionId !== targetSessionId) {
			return fail("invalid-args", `targetSessionId=${input.targetSessionId} 与 targetRole=${input.targetRole} 的现任 ${targetSessionId} 不一致。`);
		}
	} else {
		targetSessionId = input.targetSessionId;
		const seat = team.roles.find((role) => role.current === targetSessionId);
		if (seat === undefined) return fail("target-not-member", `目标会话 ${targetSessionId} 不是团队 ${team.name} 的现任成员。`);
		targetRole = seat.role;
	}
	const notice = [
		`【交接文档 handoff ${handoff.handoffId} · v${version}】团队 ${team.name} · 原角色 ${handoff.role} 的交接已转交给你（目标角色 ${targetRole}，会话 ${targetSessionId}）。`,
		`请调用 team_agency_handoff action=read team=${team.name} handoffId=${handoff.handoffId} 阅读。`,
		"请对照 Repository 与任务记录核验，发现不一致先报告。",
		"软门：read 只记录已读版本与时间回执（ack），不设硬门禁。",
	].join("\n");
	const notification = await deliverHandoffNotice({
		core, delivery, team, targetRole, targetSessionId, senderId: caller, text: notice, signal,
	});
	// Identity failure (target removed / replaced / team gone) is NOT a mere
	// notification failure: write NO binding at all and refuse explicitly, so a
	// displaced target can never read handoff content. Only an identity-valid
	// target with a failed notification gets a binding recorded (delivery-failed).
	const identity = await targetIdentityNow({ core, teamId: team.id, targetRole, targetSessionId });
	if (!identity.ok) {
		return {
			ok: false, action: "deliver", handoffId: handoff.handoffId, version, targetSessionId, targetRole,
			...fail(identity.reason, `交付期间目标身份失效（${identity.reason}：${identity.detail}）；未写 binding、未交付，失位目标不可 read。`),
		};
	}
	let recorded;
	try {
		recorded = await handoffStore.update(team.teamRoot, (ctx) => {
			const current = findHandoff(ctx.state, team, handoff.handoffId);
			if (current === null) throw Object.assign(new Error(`handoff 不存在：${handoff.handoffId}`), { code: "handoff-not-found" });
			const deliveredAt = ctx.nowIso();
			ctx.emit({
				type: "deliver", handoffId: handoff.handoffId, teamId: team.id, version, targetSessionId, targetRole, by: caller, deliveredAt,
				outcome: notification.status,
				...(notification.mode === undefined ? {} : { mode: notification.mode }),
				...(notification.reason === undefined ? {} : { reason: notification.reason }),
			});
			return { deliveredAt };
		});
	} catch (error) {
		return { ok: false, action: "deliver", handoffId: handoff.handoffId, version, targetSessionId, targetRole, ...fail(error?.code ?? "handoff-store-error", `通知已尝试但记录 deliver 绑定失败：${error?.message ?? error}`) };
	}
	const binding = { handoffId: handoff.handoffId, version, targetSessionId, targetRole, deliveredAt: recorded.deliveredAt, outcome: notification.status };
	if (notification.status !== "delivered") {
		return {
			ok: false, action: "deliver", ...binding, notification, ...fail("delivery-failed", `handoff ${handoff.handoffId} v${version} 已绑定到目标 ${targetRole}（会话 ${targetSessionId}），但通知投递失败（${notification.reason ?? "refused"}${notification.detail ? `：${notification.detail}` : ""}）；绑定已记录，目标仍可 read。`),
		};
	}
	return {
		ok: true, action: "deliver", ...binding, notification,
		message: `handoff ${handoff.handoffId} v${version} 已交付给团队 ${team.name} 的目标角色 ${targetRole}（会话 ${targetSessionId}），并通过 delivery 发送阅读通知（${notification.mode ?? "delivered"}）。`,
	};
}

async function readHandoff({ core, handoffStore, team, input, caller }) {
	const state = await handoffStore.withLockedState(team.teamRoot, (current) => current);
	const handoff = findHandoff(state, team, input.handoffId);
	if (handoff === null) return fail("handoff-not-found", `handoff 不存在：${input.handoffId}`);
	const myBindings = handoff.deliveries.filter((binding) => binding.targetSessionId === caller);
	if (myBindings.length === 0) {
		return fail("forbidden", `只有被 deliver 绑定的目标新成员可以 read handoff ${input.handoffId}（调用者 ${caller} 不是绑定目标；coordinator/原作者/其他成员不可读）。`);
	}
	const binding = myBindings[myBindings.length - 1];
	// Soft gate only covers content comprehension; identity is still re-validated:
	// a bound target who has since been removed / replaced is no longer allowed to read.
	let fresh;
	try {
		fresh = await core.getTeam(team.id);
	} catch (error) {
		return fail(error?.code ?? "store-error", `read 复核目标身份失败：${error?.message ?? error}`);
	}
	if (fresh === null || fresh === undefined) return fail("team-changed", `read 目标身份已失效：团队 ${team.name} 已被删除`);
	const currentSeat = fresh.roles.find((role) => role.role === binding.targetRole);
	if (currentSeat === undefined || currentSeat.current !== caller) {
		return fail("target-changed", `read 目标身份已失效：会话 ${caller} 已不是团队 ${team.name} 角色 ${binding.targetRole} 的现任（被撤下后不可读）。`);
	}
	const meta = handoff.versions.find((entry) => entry.version === binding.version);
	if (meta === undefined) return fail("handoff-corrupt", `handoff ${input.handoffId} 绑定版本 v${binding.version} 的元数据缺失`);
	const content = handoffStore.readContent(team.teamRoot, meta);
	let ack;
	try {
		ack = await handoffStore.update(team.teamRoot, (ctx) => {
			const current = findHandoff(ctx.state, team, handoff.handoffId);
			if (current === null) throw Object.assign(new Error(`handoff 不存在：${handoff.handoffId}`), { code: "handoff-not-found" });
			const ackedAt = ctx.nowIso();
			ctx.emit({ type: "read", handoffId: handoff.handoffId, teamId: team.id, version: binding.version, readerSessionId: caller, ackedAt });
			return { command: "read", version: binding.version, readerSessionId: caller, ackedAt };
		});
	} catch (error) {
		return fail(error?.code ?? "handoff-store-error", String(error?.message ?? error));
	}
	const metadata = {
		handoffId: handoff.handoffId, version: binding.version, team: team.name, role: handoff.role,
		authorSessionId: meta.authorSessionId, submittedAt: meta.submittedAt, digest: meta.digest, fileName: meta.fileName,
		targetSessionId: binding.targetSessionId, targetRole: binding.targetRole, deliveredAt: binding.deliveredAt, deliveredBy: binding.by, deliverOutcome: binding.outcome,
	};
	return {
		ok: true, action: "read", handoffId: handoff.handoffId, version: binding.version, content, metadata,
		ack: { version: ack.version, readerSessionId: ack.readerSessionId, ackedAt: ack.ackedAt },
		message: `handoff ${handoff.handoffId} 版本 v${binding.version} 已读；已记录 ack（reader=${caller}，ackedAt=${ack.ackedAt}）。软门：只证明读取该版本，不做硬门禁。`,
	};
}

export function formatHandoffResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const lines = [`handoff ${result.action ?? "?"} 失败 [${result.error?.code ?? "error"}]：${result.error?.message ?? "未知错误"}`];
		if (result.handoffId !== undefined) lines.push(`handoffId：${result.handoffId}${result.version !== undefined ? `；version：v${result.version}` : ""}`);
		if (result.targetSessionId !== undefined) lines.push(`绑定目标：角色 ${result.targetRole}，会话 ${result.targetSessionId}${result.outcome ? `（通知 outcome=${result.outcome}）` : ""}`);
		if (result.missing !== undefined) lines.push(`缺失硬节：${result.missing.join("、") || "无"}；空白硬节：${result.empty.join("、") || "无"}`);
		return lines.join("\n");
	}
	if (result.action === "submit") return result.message;
	if (result.action === "deliver") return `${result.message}\n绑定：handoff ${result.handoffId} v${result.version} → 角色 ${result.targetRole}（会话 ${result.targetSessionId}）；通知：${result.notification?.status}${result.notification?.mode ? `/${result.notification.mode}` : ""}`;
	if (result.action === "read") {
		return [
			`handoff ${result.handoffId} 版本 v${result.version}（团队 ${result.metadata.team} · 角色 ${result.metadata.role}；作者会话 ${result.metadata.authorSessionId}；提交 ${result.metadata.submittedAt}；digest=${result.metadata.digest}）`,
			`绑定目标：角色 ${result.metadata.targetRole}，会话 ${result.metadata.targetSessionId}；交付 ${result.metadata.deliveredAt}（outcome=${result.metadata.deliverOutcome}）`,
			"--- 文档（插件生成的头部事实 + 作者 AGC 正文） ---",
			result.content,
			"--- 回执 ---",
			`ack：version=v${result.ack.version}，reader=${result.ack.readerSessionId}，ackedAt=${result.ack.ackedAt}（${result.message}）`,
		].join("\n");
	}
	return result.message ?? `handoff ${result.action} 完成。`;
}
