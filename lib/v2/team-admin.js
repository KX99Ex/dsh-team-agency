// 0.10.2 v2 team_agency_team: coordinator-only roster writes over team-core.
//
// Actions: create / delete / add-role / remove-role / set-role / clear-role / set-role-duty /
//          set-context-watch (Step 3b handoff-alert watermark config) /
//          block-member / unblock-member (Step 3a temporary mute; send-only effect).
// create never accepts instructions (human-only via core.human). delete asks the
// human through userQuestions (only an explicit confirm label returns true;
// missing service/timeout/cancel => false => core confirmation-denied) and the
// core re-checks the full team snapshot during confirmation (team-changed).

import { askDialog, preview, wellFormed } from "../shared.js";
import { DEFAULT_BLOCK_MINUTES, MAX_BLOCK_MINUTES } from "./block-store.js";

export const TEAM_V2_ACTIONS = Object.freeze(["create", "delete", "add-role", "remove-role", "set-role", "clear-role", "set-role-duty", "set-context-watch", "block-member", "unblock-member"]);
export const TEAM_DELETE_DIALOG_ID = "team-agency-v2-team-delete";
const CONFIRM_TIMEOUT_MS = 180000;

function fail(code, message) {
	return { ok: false, error: { code, message } };
}

function validateTeamArgs(args) {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return { error: { code: "invalid-args", message: "team 参数必须是对象。" } };
	const action = args.action;
	if (typeof action !== "string" || !TEAM_V2_ACTIONS.includes(action)) return { error: { code: "invalid-action", message: `action 必须是 ${TEAM_V2_ACTIONS.join(" / ")} 之一。` } };
	if (Object.prototype.hasOwnProperty.call(args, "instructions") && args.instructions !== undefined) {
		return { error: { code: "instructions-human-only", message: "团队指令只能由人工通过 core.human.setTeamInstructions 设置（需确认）；team 工具不接受 instructions。" } };
	}
	const allowedByAction = {
		create: new Set(["action", "team", "name", "teamRoot", "contextMode", "contextWatch", "topology"]),
		delete: new Set(["action", "team"]),
		"set-context-watch": new Set(["action", "team", "thresholdPercent", "roles"]),
		"add-role": new Set(["action", "team", "role", "duty"]),
		"remove-role": new Set(["action", "team", "role"]),
		"set-role": new Set(["action", "team", "role", "sessionId"]),
		"clear-role": new Set(["action", "team", "role"]),
		"set-role-duty": new Set(["action", "team", "role", "duty"]),
		"block-member": new Set(["action", "team", "role", "durationMinutes", "reason"]),
		"unblock-member": new Set(["action", "team", "role"]),
	};
	const unknown = Object.keys(args).filter((key) => !allowedByAction[action].has(key));
	if (unknown.length > 0) return { error: { code: "invalid-args", message: `action=${action} 不接受字段：${unknown.join("、")}。` } };
	if (action === "create") {
		if (args.team !== undefined && args.name !== undefined && args.team !== args.name) return { error: { code: "invalid-args", message: "team 与 name 同时给出时必须一致（团队名）。" } };
		const name = args.team ?? args.name;
		if (typeof name !== "string" || name.trim() === "") return { error: { code: "invalid-args", message: "create 需要团队名（team 或 name）。" } };
		if (typeof args.teamRoot !== "string" || args.teamRoot.trim() === "") return { error: { code: "invalid-args", message: "create 需要 teamRoot（绝对路径）。" } };
		return {
			value: {
				action, name: name.trim(), teamRoot: args.teamRoot,
				...(args.contextMode === undefined ? {} : { contextMode: args.contextMode }),
				...(args.contextWatch === undefined ? {} : { contextWatch: args.contextWatch }),
				...(args.topology === undefined ? {} : { topology: args.topology }),
			},
		};
	}
	if (typeof args.team !== "string" || args.team.trim() === "") return { error: { code: "invalid-args", message: `action=${action} 需要 team（已存在的团队名）。` } };
	if (action === "delete") return { value: { action, team: args.team.trim() } };
	if (action === "set-context-watch") {
		const hasThreshold = args.thresholdPercent !== undefined;
		const hasRoles = args.roles !== undefined;
		if (!hasThreshold && !hasRoles) return { error: { code: "invalid-args", message: "set-context-watch 需要 thresholdPercent 或 roles（至少一个）。" } };
		if (hasThreshold && (typeof args.thresholdPercent !== "number" || !Number.isInteger(args.thresholdPercent) || args.thresholdPercent <= 0 || args.thresholdPercent >= 100)) {
			return { error: { code: "invalid-args", message: "thresholdPercent 必须是 1–99 的整数百分比。" } };
		}
		if (hasRoles && !(args.roles === "all" || (Array.isArray(args.roles) && args.roles.length > 0))) {
			return { error: { code: "invalid-args", message: "roles 必须是 \"all\" 或非空角色名数组（角色须已存在且非 coordinator）。" } };
		}
		return {
			value: {
				action, team: args.team.trim(),
				...(hasThreshold ? { thresholdPercent: args.thresholdPercent } : {}),
				...(hasRoles ? { roles: args.roles } : {}),
			},
		};
	}
	if (typeof args.role !== "string" || args.role.trim() === "") return { error: { code: "invalid-args", message: `action=${action} 需要 role（角色名）。` } };
	if (action === "set-role") {
		if (typeof args.sessionId !== "string" || args.sessionId.trim() === "") return { error: { code: "invalid-args", message: "set-role 需要 sessionId（非空会话 id）。" } };
		return { value: { action, team: args.team.trim(), role: args.role.trim(), sessionId: args.sessionId.trim() } };
	}
	if (action === "add-role" || action === "set-role-duty") {
		if (action === "set-role-duty" && args.duty === undefined) return { error: { code: "invalid-args", message: "set-role-duty 需要 duty（字符串；空字符串表示清空）。" } };
		if (args.duty !== undefined && typeof args.duty !== "string") return { error: { code: "invalid-args", message: "duty 必须是字符串（可为空字符串以清空）。" } };
		return { value: { action, team: args.team.trim(), role: args.role.trim(), ...(args.duty === undefined ? {} : { duty: args.duty.trim() }) } };
	}
	if (action === "block-member") {
		let durationMinutes = DEFAULT_BLOCK_MINUTES;
		if (args.durationMinutes !== undefined) {
			if (typeof args.durationMinutes !== "number" || !Number.isFinite(args.durationMinutes) || args.durationMinutes <= 0 || args.durationMinutes > MAX_BLOCK_MINUTES) {
				return { error: { code: "invalid-args", message: `durationMinutes 必须是 (0, ${MAX_BLOCK_MINUTES}] 的有限数字（分钟；默认 ${DEFAULT_BLOCK_MINUTES}）。` } };
			}
			durationMinutes = args.durationMinutes;
		}
		if (args.reason !== undefined && (typeof args.reason !== "string" || args.reason.trim() === "")) {
			return { error: { code: "invalid-args", message: "block-member 的 reason 若给出必须是非空字符串。" } };
		}
		return {
			value: {
				action, team: args.team.trim(), role: args.role.trim(), durationMinutes,
				...(args.reason === undefined ? {} : { reason: args.reason.trim() }),
			},
		};
	}
	if (action === "unblock-member") return { value: { action, team: args.team.trim(), role: args.role.trim() } };
	return { value: { action, team: args.team.trim(), role: args.role.trim() } };
}

/** Strict delete confirmation answer: exact question id + exactly one selected label "确认删除". */
export function parseTeamDeleteAnswer(answer) {
	const list = Array.isArray(answer?.answers) ? answer.answers : [];
	const item = list.find((entry) => entry?.id === TEAM_DELETE_DIALOG_ID);
	if (item === undefined) return { confirmed: false, reason: "答卷缺少本次删除问题 id（team-agency-v2-team-delete）" };
	const selected = Array.isArray(item.selected) ? item.selected : [];
	if (selected.length !== 1) return { confirmed: false, reason: selected.length === 0 ? "未选择（默认取消）" : `答案不是单一选项（${selected.join("、")}）；默认取消` };
	if (selected[0] !== "确认删除") return { confirmed: false, reason: `选择「${String(selected[0])}」不是「确认删除」` };
	return { confirmed: true };
}

async function confirmDeleteTeam({ userQuestions, agent, signal, preview: detail, timeoutMs = CONFIRM_TIMEOUT_MS }) {
	if (userQuestions === undefined || userQuestions === null || typeof userQuestions.ask !== "function") return false;
	const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : CONFIRM_TIMEOUT_MS;
	const controller = new AbortController();
	let timedOut = false;
	let aborted = false;
	let timer;
	const timeoutPromise = new Promise((_resolve, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			reject(Object.assign(new Error(`删除确认 ${limit}ms 内未确认（默认取消）`), { code: "TEAM_DELETE_TIMEOUT" }));
		}, limit);
	});
	let forward;
	const abortPromise = new Promise((_resolve, reject) => {
		forward = () => {
			aborted = true;
			controller.abort();
			reject(Object.assign(new Error("删除确认已取消（调用方 signal 已 abort）"), { code: "TEAM_DELETE_ABORTED" }));
		};
		if (signal?.aborted) forward();
		else signal?.addEventListener?.("abort", forward, { once: true });
	});
	try {
		const request = askDialog(userQuestions, {
			questions: [{
				id: TEAM_DELETE_DIALOG_ID,
				header: "删除团队确认",
				question: wellFormed(`确认删除团队 ${detail?.teamName ?? "?"} 的注册？此操作不可撤销（不删除 teamRoot 旧文件）。`),
				detail: wellFormed([
					`团队：${detail?.teamName ?? "?"}（id ${detail?.teamId ?? "?"}）`,
					`teamRoot：${detail?.teamRoot ?? "?"}`,
					"",
					detail?.detail ?? "",
					"",
					"只有明确选择「确认删除」才执行；取消/超时/无确认服务均不执行（零变更）。",
					"确认期间若团队发生任何变更（加角色、换任、改指令等）将拒绝删除并报告原因。",
				].join("\n")),
				options: [
					{ label: "确认删除", description: "删除团队注册；teamRoot 文件不删除、旧文件保留" },
					{ label: "取消", description: "不执行，零变更" },
				],
			}],
			agent,
			signal: controller.signal,
		});
		const answer = await Promise.race([request, timeoutPromise, abortPromise]);
		// Any answer arriving after timeout/abort is ignored (even if the answerer ignores abort).
		if (timedOut || aborted || controller.signal.aborted || signal?.aborted) return false;
		return parseTeamDeleteAnswer(answer).confirmed === true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener?.("abort", forward);
	}
}

async function findTeamByName(core, name) {
	const teams = await core.listTeams();
	const team = teams.find((entry) => entry.name === name);
	if (team === undefined) throw Object.assign(new Error(`团队不存在：${name}`), { code: "team-not-found" });
	return team;
}

/**
 * Execute one team_agency_team action. Returns { ok, action, team?, message?, error? }.
 */
export async function runTeamAction({ core, blockStore, contextWatcher, args, caller, userQuestions, agent, signal, timeoutMs = CONFIRM_TIMEOUT_MS } = {}) {
	const validated = validateTeamArgs(args);
	if (validated.error !== undefined) return { ok: false, action: args?.action, ...fail(validated.error.code, validated.error.message) };
	const input = validated.value;
	if (typeof caller !== "string" || caller.trim() === "") return { ok: false, action: input.action, ...fail("invalid-caller", "无法确定调用者会话（exec.agent.id 缺失）。") };
	if (core === undefined) return { ok: false, action: input.action, ...fail("unsupported", "团队核心未注入。") };
	try {
		if (input.action === "create") {
			const team = await core.createTeam({
				name: input.name, teamRoot: input.teamRoot,
				...(input.contextMode === undefined ? {} : { contextMode: input.contextMode }),
				...(input.contextWatch === undefined ? {} : { contextWatch: input.contextWatch }),
				...(input.topology === undefined ? {} : { topology: input.topology }),
			}, caller);
			return { ok: true, action: "create", team, message: `建队成功：团队 ${team.name}（id ${team.id}）；teamRoot=${team.teamRoot}；contextMode=${team.contextMode}；创建者已自动成为 coordinator。` };
		}
		const team = await findTeamByName(core, input.team);
		if (input.action === "delete") {
			const deleted = await core.deleteTeam(team.id, caller, { confirm: (detail) => confirmDeleteTeam({ userQuestions, agent, signal, preview: detail, timeoutMs }) });
			return { ok: true, action: "delete", teamId: deleted.teamId, deletedTeam: deleted.team, message: `已删除团队 ${deleted.team.name}（id ${deleted.teamId}）的注册；teamRoot 文件保留，未删除任何文件。` };
		}
		if (input.action === "set-context-watch") {
			const checkThreshold = typeof contextWatcher?.validateTeamThreshold === "function"
				? ({ team: candidateTeam, contextWatch }) => contextWatcher.validateTeamThreshold(candidateTeam, contextWatch)
				: undefined;
			const updated = await core.setContextWatch(
				team.id,
				{ ...(input.thresholdPercent === undefined ? {} : { thresholdPercent: input.thresholdPercent }), ...(input.roles === undefined ? {} : { roles: input.roles }) },
				caller,
				checkThreshold === undefined ? {} : { checkThreshold },
			);
			const watch = updated.contextWatch;
			const rolesText = Array.isArray(watch.roles) ? watch.roles.join("、") : "全部非 coordinator 现任角色";
			return {
				ok: true, action: "set-context-watch", team: updated, contextWatch: watch,
				message: `已更新团队 ${updated.name} 的上下文换班预警配置：thresholdPercent=${watch.thresholdPercent}%，roles=${rolesText}。仅 handoff-alert 模式生效；只提醒 coordinator，不自动换人；同一次越线只提醒一次（回落再升、涨到更高档、角色换人或配置变更后会再提醒）。`,
			};
		}
		if (input.action === "add-role") {
			const updated = await core.addRole(team.id, input.role, caller, input.duty ?? "");
			const stored = updated.roles?.find((entry) => entry.role === input.role);
			return {
				ok: true, action: "add-role", team: updated, role: input.role, duty: stored?.duty ?? "",
				message: `已添加角色 ${input.role}（vacant）${stored?.duty ? "；已设置职责（duty）" : ""}。`,
			};
		}
		if (input.action === "set-role-duty") {
			const updated = await core.setRoleDuty(team.id, input.role, input.duty, caller);
			const stored = updated.roles?.find((entry) => entry.role === input.role);
			return {
				ok: true, action: "set-role-duty", team: updated, role: input.role, duty: stored?.duty ?? input.duty,
				message: `已更新角色 ${input.role} 的职责（duty）；已绑定会话的 prompt 快照不变，下一次 set-role 才生效。`,
			};
		}
		if (input.action === "remove-role") {
			const updated = await core.removeRole(team.id, input.role, caller);
			return { ok: true, action: "remove-role", team: updated, role: input.role, message: `已删除角色 ${input.role}（custom topology 中引用该角色的边同步移除）。` };
		}
		if (input.action === "set-role") {
			const updated = await core.setRole(team.id, input.role, input.sessionId, caller);
			return { ok: true, action: "set-role", team: updated, role: input.role, sessionId: input.sessionId, message: `已设定角色 ${input.role} 的现任为 ${input.sessionId}。` };
		}
		if (input.action === "block-member" || input.action === "unblock-member") {
			const coord = team.roles?.find((entry) => entry.role === "coordinator");
			if (coord === undefined || coord.current !== caller) {
				return { ok: false, action: input.action, ...fail("not-coordinator", `只有团队 ${team.name} 的现任 coordinator 可以 ${input.action}。`) };
			}
			if (input.role === "coordinator") return { ok: false, action: input.action, ...fail("coordinator-protected", "不能禁言/解除 coordinator 角色本身（仅普通成员可被临时禁言）。") };
			const seat = team.roles?.find((entry) => entry.role === input.role);
			if (seat === undefined) return { ok: false, action: input.action, ...fail("role-not-found", `团队 ${team.name} 不存在角色 ${input.role}。`) };
			if (blockStore === undefined || blockStore === null) return { ok: false, action: input.action, ...fail("unsupported", "禁言存储未注入。") };
			if (input.action === "block-member") {
				const entry = await blockStore.block({ teamRoot: team.teamRoot, teamId: team.id, role: input.role, durationMinutes: input.durationMinutes, by: caller, reason: input.reason ?? "" });
				const holder = typeof seat.current === "string" && seat.current !== "" ? seat.current : "vacant（空缺）";
				return {
					ok: true, action: "block-member", team, role: input.role, blocked: entry,
					message: `已将角色 ${input.role}（现任 ${holder}）临时禁言至 ${entry.blockedUntil}（自 ${entry.blockedAt} 起 ${input.durationMinutes} 分钟${entry.reason ? `；reason: ${entry.reason}` : ""}）。仅阻止该角色现任的队内 send（含 roles[]/广播；不投递、不唤醒任何目标）；task.done / handoff.submit / 名册变更不受影响；到期自动失效，可 unblock-member 提前解除。请 coordinator 自行向用户报告该状态。`,
				};
			}
			const unblocked = await blockStore.unblock({ teamRoot: team.teamRoot, teamId: team.id, role: input.role });
			return {
				ok: true, action: "unblock-member", team, role: input.role, removed: unblocked.removed, wasActive: unblocked.wasActive, unblocked: unblocked.entry,
				message: unblocked.removed
					? `已解除角色 ${input.role} 的禁言（原禁言至 ${unblocked.entry.blockedUntil}${unblocked.wasActive === false ? "；该条目已过期" : ""}）。`
					: `角色 ${input.role} 当前未被禁言（无禁言条目）。`,
			};
		}
		if (input.action === "clear-role") {
			const updated = await core.clearRole(team.id, input.role, caller);
			return { ok: true, action: "clear-role", team: updated, role: input.role, message: `已清空角色 ${input.role}（vacant）。` };
		}
		return { ok: false, action: input.action, ...fail("invalid-action", `未知 action：${String(input.action)}`) };
	} catch (error) {
		const code = typeof error?.code === "string" ? error.code : "error";
		return { ok: false, action: input.action, ...fail(code, String(error?.message ?? error)) };
	}
}

export function formatTeamResult(result) {
	if (result === null || typeof result !== "object") return String(result ?? "");
	if (result.ok !== true) {
		const code = result.error?.code ?? "error";
		const message = result.error?.message ?? "未知错误";
		return `team ${result.action ?? "?"} 失败 [${code}]：${message}`;
	}
	const lines = [result.message ?? `team ${result.action} 完成。`];
	if (result.team !== undefined && result.action !== "delete") {
		const team = result.team;
		const roleName = result.role;
		if (roleName !== undefined) {
			const role = team.roles?.find((entry) => entry.role === roleName);
			if (role === undefined) lines.push(`角色 ${roleName}：已不在名册中`);
			else {
				lines.push(`角色 ${roleName}：现任 ${typeof role.current === "string" && role.current !== "" ? role.current : "vacant（空缺）"}`);
				if (result.action === "add-role" || result.action === "set-role-duty") lines.push(`职责（duty）：${typeof role.duty === "string" && role.duty !== "" ? role.duty : "（未设置）"}`);
			}
		}
		if (result.action === "create") {
			lines.push(`角色 coordinator：现任 ${team.roles?.find((entry) => entry.role === "coordinator")?.current ?? "vacant"}`);
			if (team.contextMode === "handoff-alert" && team.contextWatch !== undefined) {
				lines.push(`上下文换班预警：thresholdPercent=${team.contextWatch.thresholdPercent}%；roles=${Array.isArray(team.contextWatch.roles) ? team.contextWatch.roles.join("、") : "all（所有非 coordinator 现任角色）"}；仅提醒 coordinator，不自动换人`);
			}
		}
		if (result.action === "set-context-watch" && result.contextWatch !== undefined) {
			lines.push(`上下文换班预警：thresholdPercent=${result.contextWatch.thresholdPercent}%；roles=${Array.isArray(result.contextWatch.roles) ? result.contextWatch.roles.join("、") : "all（所有非 coordinator 现任角色）"}；仅提醒 coordinator，不自动换人`);
		}
		if (result.action === "block-member" && result.blocked !== undefined) {
			lines.push(`禁言状态：角色 ${result.blocked.role} 禁言至 ${result.blocked.blockedUntil}（reason: ${result.blocked.reason || "未给出"}）`);
		}
	}
	return lines.join("\n");
}
