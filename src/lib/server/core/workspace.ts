import { homedir } from "node:os"
import type { Settings } from "$lib/types/settings"
import { CLARA_DIR } from "./paths.ts"
import { domainQuery } from "./domain-client.ts"

export const CLARA_DATA_DIR = CLARA_DIR
const HOME_DIR = homedir()

export interface PathExpansionContext {
	workspace?: string
	playbookId?: string
	playbookCwd?: string
	playbookCwdResolver?: (playbookId: string) => string
}

function query<T>(op: string, value?: unknown, context?: string | PathExpansionContext, cwd?: string): T {
	const ctx = typeof context === "string" ? { workspace: context } : context
	const resolver = ctx?.playbookCwdResolver
	const resolved: string[] = []
	for (;;) {
		const reply = domainQuery<T>({
			domain: "paths",
			op,
			value,
			cwd,
			home: HOME_DIR,
			context: ctx && { workspace: ctx.workspace, playbookId: ctx.playbookId, playbookCwd: ctx.playbookCwd },
			resolver: !!resolver,
			resolved,
		})
		if (reply.error !== undefined) throw new Error(reply.error)
		if (reply.cwd !== undefined && resolver) {
			resolved.push(resolver(reply.cwd))
			continue
		}
		return reply.result
	}
}

// JSON omits undefined fields. Reattach those unchanged values after the native
// string transformation; the execution host never evaluates the path policy.
function restoreUndefined(before: unknown, after: unknown): unknown {
	if (typeof before === "function" || typeof before === "symbol") return before
	if (before === undefined && after == null) return undefined
	if (Array.isArray(before) && Array.isArray(after))
		return before.map((entry, index) => restoreUndefined(entry, after[index]))
	if (before && after && typeof before === "object" && typeof after === "object") {
		const output = { ...after } as Record<string, unknown>
		for (const [key, value] of Object.entries(before)) output[key] = restoreUndefined(value, output[key])
		return output
	}
	return after
}

export function defaultWorkspace(): string {
	return query("defaultWorkspace")
}
export function expandPath(value: string, context?: string | PathExpansionContext): string {
	return query("expandPath", value, context)
}
export function expandBasePath(value: string): string {
	return query("expandBasePath", value)
}
export function expandPlaybookCwdPath(value: string, context: string | PathExpansionContext): string {
	return query("expandPlaybookCwdPath", value, context)
}
export function expandPaths<T>(value: T, context?: string | PathExpansionContext): T {
	return restoreUndefined(value, query("expandPaths", value, context)) as T
}
export function expandSettings(settings: Settings): Settings {
	return restoreUndefined(settings, query("expandSettings", settings)) as Settings
}
export function defaultPlaybookCwd(id: string): string {
	return query("defaultPlaybookCwd", id)
}
export function resolvePlaybookCwd(id: string, cwd?: string): string {
	return query("resolvePlaybookCwd", id, undefined, cwd)
}
export function valueUsesPlaybookCwd(value: unknown): boolean {
	return query("valueUsesPlaybookCwd", value)
}
