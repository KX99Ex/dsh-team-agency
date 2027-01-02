// Transactions are short: never hold a filesystem lock while waiting for a UI or a host operation.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

export function stateError(code, message = code) {
	return Object.assign(new Error(message), { code });
}

export function revision(value) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function readOptional(file) {
	let stat;
	try { stat = lstatSync(file); } catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
	if (!stat.isFile() || stat.isSymbolicLink()) throw stateError("unsafe-file", `Not a regular file: ${file}`);
	return readFileSync(file, "utf8");
}

export function serialQueue() {
	let tail = Promise.resolve();
	return (work) => {
		const result = tail.then(work);
		tail = result.then(() => {}, () => {});
		return result;
	};
}

export async function withFileLock(file, work) {
	const dir = path.dirname(file);
	await mkdir(dir, { recursive: true, mode: 0o700 });
	if (lstatSync(dir).isSymbolicLink()) throw stateError("unsafe-directory", dir);
	const lock = `${file}.lock`;
	let fd;
	try { fd = await open(lock, "wx", 0o600); } catch (error) {
		if (error.code === "EEXIST") throw stateError("busy", `busy: ${lock}`);
		// Windows can surface a transient EPERM/EACCES when the previous holder is
		// closing/unlinking the lock file (delete-pending). Treat it as contention so
		// the caller's bounded busy-retry loop serializes instead of failing spuriously.
		if (error.code === "EPERM" || error.code === "EACCES") throw stateError("busy", `busy: ${lock}（${error.code} transient）`);
		throw error;
	}
	try {
		return await work();
	} finally {
		try { await fd.close(); } finally { await unlink(lock); }
	}
}

export async function atomicJson(file, value) {
	const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
	const fd = await open(tmp, "wx", 0o600);
	try {
		try {
			await fd.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
			await fd.sync();
		} finally { await fd.close(); }
		await rename(tmp, file);
	} catch (error) {
		await unlink(tmp).catch(() => {});
		throw error;
	}
}

export function mutateCopy(value, mutate) {
	const draft = structuredClone(value);
	const result = mutate(draft);
	if (result && typeof result.then === "function") {
		Promise.resolve(result).catch(() => {});
		throw stateError("async-mutator");
	}
	return structuredClone(draft);
}
