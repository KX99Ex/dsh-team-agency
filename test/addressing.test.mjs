// F3 定向测试：resolveAddress 统一寻址（单目标/数组共用、team 表达式、resident 预留、id: 字面转义）。
import { resolveAddress, resolveTargetList, resolveTargets, targetLabel } from "../lib/addressing.js";

const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const roles = (overrides = []) => [
	{ role: "coordinator", current: "session-self", pending: null, history: [] },
	{ role: "worker-a", current: "session-worker-a", pending: null, history: [] },
	{ role: "worker-b", current: "session-worker-b", pending: null, history: [] },
	{ role: "reviewer", current: null, pending: null, history: [] },
	...overrides,
];
const teams = [
	{ name: "night-shift", workspace: "/w", policy: { writer: "coordinator" }, roles: roles() },
	{ name: "vacant-team", workspace: "/w", policy: { writer: "coordinator" }, roles: [{ role: "coordinator", current: null, pending: null, history: [] }, { role: "worker-a", current: "session-x", pending: null, history: [] }] },
];

// 1) 裸 ID：单/数组同一结果，targetLabel 原样回 ID
{
	const single = resolveAddress("session-worker-a", teams, "session-self");
	const viaTargets = resolveTargets("session-worker-a", teams, "session-self");
	const list = resolveTargetList(["session-worker-a"], teams, "session-self");
	check("A81-address-bare-id: 裸会话 id 原样作为 sessionId，单目标/数组/targetLabel 行为一致", single.rows.length === 1 && single.rows[0].sessionId === "session-worker-a" && viaTargets.rows[0].sessionId === "session-worker-a" && list.rows.length === 1 && targetLabel(single.rows[0]) === "session-worker-a");
}
// 2) id: 显式字面 ID（保留字冲突时不被当作 alias）
{
	const escaped = resolveAddress("id:resident:real-session", teams, "session-self");
	const target = resolveAddress("id:team:literal", teams, "session-self");
	check("A81-address-id-escape: id:<字面 ID> 显式返回字面会话 id（保留字冲突不猜成 resident/team alias），空 id 拒绝", escaped.rows[0].sessionId === "resident:real-session" && target.rows[0].sessionId === "team:literal" && resolveAddress("id:", teams, "session-self").error !== undefined);
}
// 3) team:<队>/<角色>：单/数组同一解析；空缺 → no-holder
{
	const single = resolveAddress("team:night-shift/worker-a", teams, "session-worker-b", { allowBroadcast: false });
	const list = resolveTargetList(["team:night-shift/worker-a"], teams, "session-worker-b");
	const vacant = resolveAddress("team:night-shift/reviewer", teams, "session-self");
	check("A81-address-team-role: targetSessionId 与 targets 共用 team:<队>/<角色> 解析；空缺角色返回 typed no-holder（不猜人）", single.rows[0].sessionId === "session-worker-a" && list.rows[0].sessionId === "session-worker-a" && vacant.rows[0].outcome === "no-holder" && vacant.rows[0].detail === "该角色当前空缺");
}
// 4) 通配：仅现任协调者；单目标拒 *；live 过滤
{
	const allowed = resolveAddress("team:night-shift/*", teams, "session-self");
	const worker = resolveAddress("team:night-shift/*", teams, "session-worker-a");
	const single = resolveAddress("team:night-shift/*", teams, "session-self", { allowBroadcast: false });
	const live = resolveAddress("team:night-shift/*", teams, "session-self", { isLive: (id) => id !== "session-worker-b" });
	const vacant = resolveAddress("team:vacant-team/*", teams, "session-self");
	check("A81-address-wildcard: team:<队>/* 仅现任协调者可广播、单目标明确拒绝 *、live 过滤生效、空缺协调者拒绝", allowed.rows.length === 2 && allowed.rows.every((row) => row.sessionId !== "session-self") && worker.error?.includes("全队广播被拒绝") === true && single.error?.includes("单目标不支持全队广播") === true && live.rows.length === 1 && live.rows[0].sessionId === "session-worker-a" && vacant.error?.includes("空缺") === true);
}
// 5) 格式/未知团队拒绝；不把未知 alias 猜成角色/ID
{
	const malformed = resolveAddress("team:night-shift", teams, "session-self");
	const unknownTeam = resolveAddress("team:ghost/worker-a", teams, "session-self");
	const unknownRole = resolveAddress("team:night-shift/not-a-role", teams, "session-self");
	check("A81-address-invalid-no-guess: 畸形 team: 与未知团队整次拒绝；未知角色落 no-holder（不把别名猜成裸 ID）", malformed.error?.includes("寻址表达式 team:night-shift 非法") === true && unknownTeam.error?.includes("不在注册表中") === true && unknownRole.rows?.[0]?.outcome === "no-holder");
}
// 6) resident:<name> 预留接口：resolver 映射到 id；无 resolver / 未知 / 通配拒绝
{
	const resolver = (name) => name === "lint" ? "team-agency-resident-lint" : undefined;
	const single = resolveAddress("resident:lint", teams, "session-self", { resolveResident: resolver });
	const list = resolveTargetList(["resident:lint", "team-agency-resident-lint"], teams, "session-self", { resolveResident: resolver });
	const noResolver = resolveAddress("resident:lint", teams, "session-self");
	const unknown = resolveAddress("resident:nope", teams, "session-self", { resolveResident: resolver });
	const wildcard = resolveAddress("resident:*", teams, "session-self", { resolveResident: resolver });
	const errored = resolveAddress("resident:lint", teams, "session-self", { resolveResident: () => ({ error: "retired" }) });
	check("A81-address-resident-interface: resident:<name> 经注入 resolver 解析；数组按实际 ID 去重；无 resolver/未知/通配/对象错误全部拒绝", single.rows[0].sessionId === "team-agency-resident-lint" && list.rows.length === 1 && list.duplicates === 1 && noResolver.error?.includes("residency") === true && unknown.error?.includes("未知 resident:nope") === true && wildcard.error?.includes("非法") === true && errored.error === "retired");
}
// 7) 数组上限 / 空数组 / 非字符串
{
	const nine = Array.from({ length: 9 }, (_, index) => `session-${index}`);
	const tooMany = resolveTargetList(nine, teams, "session-self");
	const empty = resolveTargetList([], teams, "session-self");
	const bad = resolveTargetList(["session-a", ""], teams, "session-self");
	const dup = resolveTargetList(["session-a", "session-a", "team:night-shift/worker-a", "team:night-shift/worker-a"], teams, "session-self");
	check("A81-address-fanout-bounds: 最多 8 项、空数组/非空字符串校验、按实际 ID 去重计数", tooMany.error?.includes("最多 8 个目标") === true && empty.error?.includes("不能是空数组") === true && bad.error?.includes("非空字符串") === true && dup.rows.length === 2 && dup.duplicates === 2);
}

const failed = checks.filter((entry) => !entry.ok);
console.log(`\nF3 ADDRESSING TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length > 0) process.exitCode = 1;
