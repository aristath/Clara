import { join, resolve, sep } from "node:path"
import { userDataDir } from "../user-context"

export function scratchpadRoot(userId?: string): string {
	return join(userDataDir(userId), "scratchpad")
}

export function resolveScratchpadPath(path: string, root = scratchpadRoot()): string {
	const rel = String(path ?? "").trim().replace(/\\/g, "/")
	if (!rel) return resolve(root)
	if (rel.startsWith("/") || /^[a-z]:/i.test(rel)) {
		throw new Error("Scratchpad paths must be relative to the scratchpad root")
	}
	const parts = rel.split("/").filter(Boolean)
	if (parts.some((part) => part === "." || part === "..")) {
		throw new Error("Scratchpad paths may not contain . or .. segments")
	}
	const base = resolve(root)
	const target = resolve(base, ...parts)
	if (target !== base && !target.startsWith(`${base}${sep}`)) {
		throw new Error("Scratchpad path escapes the scratchpad root")
	}
	return target
}
