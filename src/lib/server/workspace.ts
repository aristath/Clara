import { homedir } from "node:os"
import type { Settings } from "./settings"
import { ASSISTANT_DIR, userDataDir } from "./user-context"

/**
 * The user's data root. By default `~/.assistant` — which is also where
 * the overlay system writes user-customised agents, skills, tasks, and pipelines.
 * These definitions refer to paths under it via the `@/` prefix, expanded by
 * the helpers in this module before tool execution.
 */
export const WORKSPACE_DIR = ASSISTANT_DIR

const HOME_DIR = homedir()

export function defaultWorkspace(): string {
	return userDataDir()
}

/**
 * Expand `@/foo` to `{workspace}/foo` and `~/foo` to `{homedir}/foo`.
 * Substitution is global per string — `find @/raw -name '*.md'` works
 * inside a shell command, not just at the start of a path arg.
 */
export function expandPath(s: string, workspace: string = WORKSPACE_DIR): string {
	return s
		.replace(/@\//g, `${workspace}/`)
		.replace(/~\//g, `${HOME_DIR}/`)
}

/**
 * Recursively apply `expandPath` to every string inside a value. Walks
 * arrays and plain objects; leaves other types untouched. Used to pre-
 * process tool-call arguments so any string field — `path`, `cwd`,
 * `command`, MCP-server-specific params — picks up the substitution
 * without per-tool schema knowledge.
 */
export function expandPaths<T>(value: T, workspace: string = WORKSPACE_DIR): T {
	if (typeof value === "string") {
		return expandPath(value, workspace) as T
	}
	if (Array.isArray(value)) {
		return value.map((v) => expandPaths(v, workspace)) as T
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value)) {
			out[k] = expandPaths(v, workspace)
		}
		return out as T
	}
	return value
}

/**
 * Expand `@/` and `~/` in a Settings object so the runtime sees absolute
 * paths even when settings.json contains shorthand. Use-time only — the
 * persisted settings.json keeps the user's literal `@/foo` so re-saving
 * through the UI doesn't bake in machine-specific absolute paths.
 *
 * The `workspace` field itself only honours `~/` (an `@/` here would be
 * self-referential). Once that's resolved, every other string field gets
 * full `@/` + `~/` substitution against it.
 */
export function expandSettings(settings: Settings): Settings {
	const rawWorkspace = settings.workspace || defaultWorkspace()
	const workspace = rawWorkspace.replace(/~\//g, `${HOME_DIR}/`)
	const rest = expandPaths(settings, workspace)
	return { ...rest, workspace }
}
