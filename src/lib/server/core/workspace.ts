import { homedir } from "node:os"
import type { Settings } from "$lib/types/settings"
import { CLARA_DIR } from "./paths.ts"
import { currentUserId, userDataDir } from "./users.ts"

/**
 * Shared device data root. This is where app-level state such as app.sqlite
 * and shared integrations live.
 */
export const CLARA_DATA_DIR = CLARA_DIR

const HOME_DIR = homedir()

export interface PathExpansionContext {
	workspace?: string
}

function defaultWorkspaceForUser(userId: string = currentUserId()): string {
	return userDataDir(userId)
}

export function defaultWorkspace(): string {
	return defaultWorkspaceForUser()
}

/**
 * Expand path shorthands inside a string:
 * - `@/foo` to Clara's shared data root (`~/.clara/foo`)
 * - `~/foo` to the OS home directory
 */
export function expandPath(s: string, _context: string | PathExpansionContext = defaultWorkspace()): string {
	return expandBasePath(s)
}

export function expandBasePath(s: string): string {
	return s.replace(/@\//g, `${CLARA_DIR}/`).replace(/~\//g, `${HOME_DIR}/`)
}

/**
 * Recursively apply `expandPath` to every string inside a value. Walks
 * arrays and plain objects; leaves other types untouched. Used to pre-
 * process tool-call arguments so any string field — `path`, `cwd`,
 * `command`, MCP-server-specific params — picks up the substitution
 * without per-tool schema knowledge.
 */
export function expandPaths<T>(value: T, _context: string | PathExpansionContext = defaultWorkspace()): T {
	if (typeof value === "string") {
		return expandPath(value) as T
	}
	if (Array.isArray(value)) {
		return (value as unknown[]).map((v) => expandPaths(v)) as T
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value)) {
			out[k] = expandPaths(v)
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
 * The `workspace` field itself expands `@/` and `~/`. Every other string field
 * uses the same global shorthand rules.
 */
export function expandSettings(settings: Settings): Settings {
	const rawWorkspace = settings.workspace || defaultWorkspace()
	const workspace = expandPath(rawWorkspace)
	const rest = expandPaths(settings)
	return { ...rest, workspace }
}
