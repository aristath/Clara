import { homedir } from "node:os"
import type { Settings } from "$lib/types/settings"
import { CLARA_DIR } from "./paths.ts"
import { domainQuery } from "./domain-client.ts"
import { restoreUndefined } from "./go-values.ts"

export const CLARA_DATA_DIR = CLARA_DIR
const HOME_DIR = homedir()

export interface PathExpansionContext {
	workspace?: string
	playbookId?: string
	playbookCwd?: string
	playbookCwdResolver?: (playbookId: string) => string
}

function query<T>(
	op: string,
	value?: unknown,
	context?: string | PathExpansionContext,
	cwd?: string,
	tool?: string,
): T {
	const ctx = typeof context === "string" ? { workspace: context } : context
	const resolver = ctx?.playbookCwdResolver
	const resolved: string[] = []
	let verbatimInputs: string[] | undefined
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
			tool,
			verbatimInputs,
		})
		if (reply.error !== undefined) throw new Error(reply.error)
		verbatimInputs ??= reply.verbatimInputs
		if (reply.cwd !== undefined && resolver) {
			resolved.push(resolver(reply.cwd))
			continue
		}
		return reply.result
	}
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

export function expandToolArgumentPaths(
	name: string,
	args: Record<string, unknown>,
	context: string | PathExpansionContext,
) {
	return restoreUndefined(args, query("expandToolArguments", args, context, undefined, name)) as Record<
		string,
		unknown
	>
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
