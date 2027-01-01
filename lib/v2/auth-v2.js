// 0.10.2 Step 1 — new authorization namespace placeholder.
//
// The new phone/direct-message authorization store starts empty and is kept in a
// NEW file/namespace. Legacy pairs / trustedSenders / rememberTargets / blocks /
// blockedSenders live in the old policy document and are never read by this API.

import path from "node:path";

export const AUTH_V2_FILENAME = "auth-v2.json";
export const AUTH_V2_SCHEMA = 2;
export const LEGACY_AUTH_FIELDS = Object.freeze(["pairs", "trustedSenders", "rememberTargets", "blocks", "blockedSenders"]);

/** New-file path interface (old policy.json auth fields are never consulted). */
export function authV2FilePath(teamAgencyHome) {
	if (typeof teamAgencyHome !== "string" || teamAgencyHome.trim() === "") {
		throw Object.assign(new Error("teamAgencyHome 必须是目录路径字符串"), { code: "invalid-args" });
	}
	return path.join(teamAgencyHome, AUTH_V2_FILENAME);
}

/** Empty new authorization document; no legacy grants are imported. */
export function createEmptyAuthV2() {
	return { schema: AUTH_V2_SCHEMA, grants: [] };
}
