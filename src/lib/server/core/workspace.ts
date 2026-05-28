import { homedir } from "node:os"
import type { Settings } from "$lib/types/settings"
import { CLARA_DIR, GLOBAL_TASK_USER_ID, TASK_DATA_DIR } from "./paths.ts"
import { currentUserId, userDataDir } from "./users.ts"

/**
 * Shared device data root. This is where app-level state such as app.sqlite,
 * shared integrations, user task definitions, and overlays live.
 */
export const CLARA_DATA_DIR = CLARA_DIR

const HOME_DIR = homedir()

export function defaultWorkspaceForUser(userId: string = currentUserId()): string {
	return userId === GLOBAL_TASK_USER_ID ? TASK_DATA_DIR : userDataDir(userId)
}

export function defaultWorkspace(): string {
	return defaultWorkspaceForUser()
}

/**
 * Expand `@/foo` to `{workspace}/foo` and `~/foo` to `{homedir}/foo`.
 * Substitution is global per string — `find @/raw -name '*.md'` works
 * inside a shell command, not just at the start of a path arg.
 */
export function expandPath(s: string, workspace: string = defaultWorkspace()): string {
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
export function expandPaths<T>(value: T, workspace: string = defaultWorkspace()): T {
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
 * paths even when saved preferences contain shorthand. Use-time only — the
 * persisted user preference keeps the user's literal `@/foo` so re-saving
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
