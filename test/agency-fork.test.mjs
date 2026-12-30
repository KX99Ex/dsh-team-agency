// Fork-specific tests for dsh-team-agency: rename surface, legacy import,
// legacy session prefix recognition, revive consent, auto-watchdog opt-in,
// resource default, and default-off semantics.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { readFileSync } from "node:fs";
import "../lib/index.js"; // module-level wiring (recovery/read-surface extras) before direct module tests
import { importLegacyData, importLegacyAtStartup, countLegacySessions } from "../lib/legacy-import.js";
import { DEFAULT_POLICY, normalizePolicy, policyIsAtDefaults, setPolicyHomeInject } from "../lib/policy-store.js";
import { sectionsView } from "../lib/shared.js";
import { pluginSessionIdMatches } from "../lib/recovery.js";
import { teamSessionId, TEAM_SESSION_ID_SHAPE } from "../lib/team-session-command.js";
import { hasReviveConsent, saveReviveConsent, reviveConsentsFilePath } from "../lib/revive-consents.js";
import { ensureTeamAutoWatchdogs } from "../lib/watchdog-helpers.js";

const repo = path.resolve(import.meta.dirname, "..");
const checks = [];
function check(label, ok) { checks.push({ label, ok: Boolean(ok) }); console.log(`${ok ? "PASS" : "FAIL"}  ${label}`); }
const read = (rel) => readFileSync(path.join(repo, rel), "utf8");
const sha = (p) => readFileSync(p).toString("base64");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-agency-fork-test-"));
try {
	// ---- 1) rename / identity surface ----
	const pkg = JSON.parse(read("package.json"));
	const readme = read("README.md");
	check("rename: package name/version/description", pkg.name === "dsh-team-agency" && /^0\.9\.0-agency\.\d+$/u.test(pkg.version) && pkg.description.includes("a team full of agent") && pkg.description.includes("Maintained fork of dsh-team-link") && readme.includes(`version-${pkg.version.replace(/-/gu, "--")}-blue`) && readme.includes(`dsh-team-agency@${pkg.version}`));
	const cordis = read("cordis.patch.yml");
	check("rename: cordis bundle patch uses loader id team-agency + package dsh-team-agency", /- id:\s*team-agency\b/u.test(cordis) && /name:\s*'dsh-team-agency'/u.test(cordis));
	const libFiles = fs.readdirSync(path.join(repo, "lib")).filter((f) => f.endsWith(".js"));
	const libText = libFiles.map((f) => read(`lib/${f}`)).join("\n");
	const tools = ["block","export","list_sessions","recover","roster","rotate","send","status","team_append","team_archive","team_read","watch"];
	check("rename: all 12 tools are team_agency_*", tools.every((t) => libText.includes(`team_agency_${t}`)));
	check("rename: no old team_link_* tool literals remain in lib", !/team_link_/u.test(libText));
	check("rename: routes use /team-agency/*", libText.includes('"/team-agency/panel"') && libText.includes('"/team-agency/alerting"') && libText.includes('"/team-agency/export"') && !libText.includes('"/team-link/'));
	const client = read("lib/client.js");
	check("rename: client loader id/export name match package name (dsh-team-agency)", /window\.__ModuleLoader__\.load\(\{\s*\n\s*id: "dsh-team-agency"/u.test(client) && client.includes('module.exports = { name: "dsh-team-agency"'));
	check("rename: client CSS/dataset/locale/slot use team-agency", client.includes('const CSS_ID = "team-agency/client.css"') && client.includes('tag.dataset.plugin = "team-agency"') && client.includes('ctx.locale.bind("team-agency")') && client.includes('ctx.locale.register("team-agency", "en"') && client.includes('id: "team-agency.header-actions"'));
	check("rename: package/dsh patch no old dsh-team-link references", !pkg.name.includes("dsh-team-link") && !cordis.includes("dsh-team-link"));
	const indexText = read("lib/index.js");
	check("rename: index plugin identity is dsh-team-agency", indexText.includes('const name = "dsh-team-agency"') && indexText.includes('const PLUGIN_LABEL = "dsh-team-agency"'));
	check("startup: legacy import runs before policy store creation", (() => {
		const a = indexText.indexOf("importLegacyAtStartup(ctx);");
		const b = indexText.indexOf("const policy = createPolicyStore(ctx);");
		return a >= 0 && b >= 0 && a < b;
	})());

	// ---- 2) defaults / resource / watchdog config ----
	check("defaults: autoWatchdog=false, sections.role=true, sections.resources=false", DEFAULT_POLICY.autoWatchdog === false && DEFAULT_POLICY.sections.role === true && DEFAULT_POLICY.sections.resources === false);
	const normEmpty = normalizePolicy({});
	check("defaults: normalizePolicy({}) carries autoWatchdog false + resources false and is at defaults", normEmpty.autoWatchdog === false && normEmpty.sections.resources === false && policyIsAtDefaults(normEmpty) === true);
	check("resources: sectionsView defaults resources=false, explicit true is opt-in", sectionsView({}).resources === false && sectionsView({ resources: true }).resources === true && sectionsView({ resources: false }).resources === false);
	const policyOf = (flag) => ({ get: () => ({ autoWatchdog: flag, teams: [], watchdogs: [] }) });
	const noCoordTeam = { name: "fork-team", roles: [] };
	check("watchdog: attach/patrol ensure is a no-op when autoWatchdog=false", (await ensureTeamAutoWatchdogs({}, policyOf(false), undefined, { teams: [noCoordTeam] })).length === 0);
	const optedIn = await ensureTeamAutoWatchdogs({}, policyOf(true), undefined, { teams: [noCoordTeam] });
	check("watchdog: autoWatchdog=true reaches the normal ensure path", optedIn.length === 1 && optedIn[0].state === "skip");
	const explicit = await ensureTeamAutoWatchdogs({}, policyOf(false), undefined, { teams: [noCoordTeam], explicit: true });
	check("watchdog: explicit arm-team still reaches ensure even when default off", explicit.length === 1 && explicit[0].state === "skip");

	// ---- 3) legacy import fixture ----
	const legacyPolicy = {
		schema: 1, savedAt: "2026-01-01T00:00:00.000Z", foldedAt: null,
		policy: {
			receiveMode: "ask", trustedSenders: ["session-trust"], blockedSenders: [], blocks: [], rememberTargets: ["session-remember"],
			pairs: [{ a: "session-a", b: "session-b", createdAt: 1, provisional: false, expiresAt: 0 }],
			watchdogs: [{ id: "wd-old-1", team: "lanyi-test", watcherSession: "session-c", targets: ["session-d"], silentMinutes: 10, intervalMinutes: 10, expiresAt: 9999999999999, createdAt: 1, origin: "manual" }],
			teams: [{
				name: "lanyi-test", createdAt: 1700000000000, workspace: "D:\\DSH_Workspace", policy: { writer: "coordinator" },
				roles: [{ role: "coordinator", current: "team-link-night-shift-coordinator-deadbeef", pending: null, rotationAt: null, provisional: false, rotationStatus: null, history: [{ session: "team-link-night-shift-worker-a-c0ffee01", until: 1, note: "old" }] }],
				rotationBackups: [], rotationBackup: null, mode: "sessions", leadSessionId: "",
			}],
			pendingCreates: [], sections: { role: true, resources: true }, antiDrift: { ledgerTransitionGate: false },
		},
	};
	const legacyConsents = { schema: 1, consents: [
		{ team: "lanyi-test", role: "coordinator", session: "team-link-lanyi-test-coordinator-deadbeef", source: "team_link_recover:revive:userQuestions:remember", initiatedBy: "session-owner", grantedAt: "2026-12-27T06:36:19.185Z" },
		{ team: "lanyi-test", role: "worker", session: "team-link-lanyi-test-worker-c0ffee01", source: "team_link_recover:revive:userQuestions:remember", initiatedBy: "session-owner", grantedAt: "2026-12-27T06:47:30.923Z" },
	] };
	const legacyHeartbeat = { schema: 1, boot: "2026-12-27T06-51-08-803Z-52136", seq: 1 };
	function seedLegacy(home) {
		const src = path.join(home, "team-link");
		fs.mkdirSync(path.join(src, "forensics", "2026-12-27T06-51-08-803Z-52136"), { recursive: true });
		fs.writeFileSync(path.join(src, "policy.json"), JSON.stringify(legacyPolicy, null, 2) + "\n", "utf8");
		fs.writeFileSync(path.join(src, "revive-consents.json"), JSON.stringify(legacyConsents, null, 2) + "\n", "utf8");
		fs.writeFileSync(path.join(src, "forensics", "2026-12-27T06-51-08-803Z-52136", "heartbeat.json"), JSON.stringify(legacyHeartbeat) + "\n", "utf8");
		return src;
	}
	const home1 = path.join(root, "home1");
	const src1 = seedLegacy(home1);
	const dst1 = path.join(home1, "team-agency");
	const snapshot = (dir) => {
		const out = {};
		const walk = (abs, rel = "") => {
			for (const name of fs.readdirSync(abs).sort()) {
				const p = path.join(abs, name), r = rel ? `${rel}/${name}` : name;
				const st = fs.statSync(p);
				if (st.isDirectory()) walk(p, r);
				else out[r] = { bytes: sha(p), mtimeMs: st.mtimeMs };
			}
		};
		walk(dir);
		return out;
	};
	const oldBefore = snapshot(src1);
	const dry = importLegacyData({ dryRun: true, sourceDir: src1, targetDir: dst1, now: 1798600000000 });
	check("import dry-run: reports plan and writes nothing", dry.status === "dry-run" && !fs.existsSync(dst1) && dry.policy.droppedWatchdogs === 1 && dry.policy.resourcesPreviouslyEnabled === true && dry.policy.resourcesAfter === false && dry.policy.autoWatchdogAfter === false && dry.policy.preservedLegacySessions.total === 2 && dry.consents.entries === 2 && dry.forensics.boots === 1 && dry.forensics.files === 1 && JSON.stringify(snapshot(src1)) === JSON.stringify(oldBefore));
	const applied = importLegacyData({ sourceDir: src1, targetDir: dst1, now: 1798600000000 });
	const importedPolicy = JSON.parse(fs.readFileSync(path.join(dst1, "policy.json"), "utf8")).policy;
	check("import apply: creates new policy/consents/forensics/marker and transforms policy", applied.status === "imported" && fs.existsSync(path.join(dst1, "policy.json")) && fs.existsSync(path.join(dst1, "revive-consents.json")) && fs.existsSync(path.join(dst1, "team-link")) === false && fs.existsSync(path.join(dst1, "forensics", "2026-12-27T06-51-08-803Z-52136", "heartbeat.json")) && fs.existsSync(path.join(dst1, "legacy-import.json")) && importedPolicy.watchdogs.length === 0 && importedPolicy.autoWatchdog === false && importedPolicy.sections.resources === false && importedPolicy.sections.role === true && importedPolicy.teams[0].name === "lanyi-test" && importedPolicy.teams[0].roles[0].current === "team-link-night-shift-coordinator-deadbeef" && importedPolicy.pairs.length === 1 && importedPolicy.trustedSenders[0] === "session-trust" && importedPolicy.rememberTargets[0] === "session-remember");
	check("import apply: consents/forensics copied byte-for-byte and old team-link dir untouched", fs.readFileSync(path.join(dst1, "revive-consents.json")).equals(fs.readFileSync(path.join(src1, "revive-consents.json"))) && fs.readFileSync(path.join(dst1, "forensics", "2026-12-27T06-51-08-803Z-52136", "heartbeat.json")).equals(fs.readFileSync(path.join(src1, "forensics", "2026-12-27T06-51-08-803Z-52136", "heartbeat.json"))) && JSON.stringify(snapshot(src1)) === JSON.stringify(oldBefore));
	const afterApply = snapshot(dst1);
	const again = importLegacyData({ sourceDir: src1, targetDir: dst1, now: 1798600000001 });
	check("import idempotent: second run is already-imported and changes nothing", again.status === "already-imported" && JSON.stringify(snapshot(dst1)) === JSON.stringify(afterApply) && JSON.stringify(snapshot(src1)) === JSON.stringify(oldBefore));
	const homeInUse = path.join(root, "homeInUse");
	const srcInUse = seedLegacy(homeInUse);
	const dstInUse = path.join(homeInUse, "team-agency");
	fs.mkdirSync(dstInUse, { recursive: true });
	fs.writeFileSync(path.join(dstInUse, "policy.json"), "{\"keep\":true}\n", "utf8");
	const inUseBefore = sha(path.join(dstInUse, "policy.json"));
	const inUse = importLegacyData({ sourceDir: srcInUse, targetDir: dstInUse });
	check("import refuses to overwrite existing target data without marker", inUse.status === "target-in-use" && sha(path.join(dstInUse, "policy.json")) === inUseBefore && !fs.existsSync(path.join(dstInUse, "legacy-import.json")) && !fs.existsSync(path.join(dstInUse, "revive-consents.json")));
	const homeEmpty = path.join(root, "homeEmpty");
	fs.mkdirSync(homeEmpty, { recursive: true });
	const empty = importLegacyData({ sourceDir: path.join(homeEmpty, "team-link"), targetDir: path.join(homeEmpty, "team-agency") });
	check("import with no legacy source: no-op, no target created", empty.status === "no-legacy-source" && !fs.existsSync(path.join(homeEmpty, "team-agency")));
	const badHome = path.join(root, "homeBad");
	fs.mkdirSync(path.join(badHome, "team-link"), { recursive: true });
	fs.writeFileSync(path.join(badHome, "team-link", "policy.json"), "{not json", "utf8");
	const bad = importLegacyData({ sourceDir: path.join(badHome, "team-link"), targetDir: path.join(badHome, "team-agency") });
	check("import corrupt legacy policy: reports error and writes nothing", bad.status === "error" && !fs.existsSync(path.join(badHome, "team-agency")));

	// startup hook uses DSH_HOME resolution (home5), not explicit source/target
	const homeStart = path.join(root, "homeStart");
	seedLegacy(homeStart);
	const logs = [];
	setPolicyHomeInject({ env: { DSH_HOME: homeStart }, homedir: () => homeStart });
	const started = importLegacyAtStartup({ logger: { info: (m) => logs.push(m), warn: (m) => logs.push(m) } });
	check("startup hook: first start imports team-link -> team-agency and logs completion", started.status === "imported" && fs.existsSync(path.join(homeStart, "team-agency", "policy.json")) && logs.some((m) => m.includes("legacy import completed")));
	setPolicyHomeInject(null);

	// ---- 4) imported old session prefix recognition + new mint ----
	check("prefix: new team-agency- session id is recognized", pluginSessionIdMatches("night-shift", "worker-a", "team-agency-night-shift-worker-a-deadbeef"));
	check("prefix: imported legacy team-link- session id is recognized", pluginSessionIdMatches("night-shift", "worker-a", "team-link-night-shift-worker-a-deadbeef"));
	check("prefix: wrong team/role, malformed suffix, too-short suffix are rejected", !pluginSessionIdMatches("night-shift", "worker-b", "team-link-night-shift-worker-a-deadbeef") && !pluginSessionIdMatches("night-shift", "worker-a", "team-link-other-worker-a-deadbeef") && !pluginSessionIdMatches("night-shift", "worker-a", "team-link-night-shift-worker-a-xyz") && !pluginSessionIdMatches("night-shift", "worker-a", "team-link-night-shift-worker-a-dead"));
	check("prefix: TEAM_SESSION_ID_SHAPE documents new prefix; mint uses team-agency- only", TEAM_SESSION_ID_SHAPE === "team-agency-<team>-<role>-<uuid8>" && teamSessionId("night-shift", "worker-a", () => "deadbeef-0000-0000-0000-000000000000").startsWith("team-agency-night-shift-worker-a-"));
	check("import report: legacy session count sees current+history old-prefix ids", (() => { const c = countLegacySessions(importedPolicy); return c.current === 1 && c.history === 1 && c.total === 2; })());

	// ---- 5) revive consent: imported entries work; remember-save appends without losing old ----
	setPolicyHomeInject({ env: { DSH_HOME: homeStart }, homedir: () => homeStart });
	const consentsInfo = reviveConsentsFilePath();
	const oldConsentWorks = await hasReviveConsent("lanyi-test", "coordinator", "team-link-lanyi-test-coordinator-deadbeef");
	const savedNew = await saveReviveConsent({ team: "lanyi-test", role: "worker", session: "team-agency-lanyi-test-worker-0123abcd", initiatedBy: "session-owner", at: 1798600000100 });
	const newConsentWorks = await hasReviveConsent("lanyi-test", "worker", "team-agency-lanyi-test-worker-0123abcd");
	const oldStillWorks = await hasReviveConsent("lanyi-test", "coordinator", "team-link-lanyi-test-coordinator-deadbeef");
	const consentFile = JSON.parse(fs.readFileSync(path.join(homeStart, "team-agency", "revive-consents.json"), "utf8"));
	check("consent: imported legacy consent works and new consent saves under team-agency dir", consentsInfo.ok && consentsInfo.file === path.join(homeStart, "team-agency", "revive-consents.json") && oldConsentWorks && savedNew.ok && savedNew.file === consentsInfo.file && newConsentWorks && oldStillWorks && consentFile.consents.length === 3);
	setPolicyHomeInject(null);
} finally {
	try { setPolicyHomeInject(null); } catch { /* ignore */ }
	try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
}
const failed = checks.filter((c) => !c.ok);
console.log(`\nFORK TESTS: ${checks.length - failed.length}/${checks.length} passed, ${failed.length} failed`);
if (failed.length) process.exitCode = 1;
