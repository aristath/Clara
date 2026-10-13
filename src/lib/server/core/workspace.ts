import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import type { Settings } from "$lib/types/settings"
import { firstNonEmpty } from "@clara/shared"
import { CLARA_DIR, PLAYBOOKS_DIR } from "./paths.ts"
import { currentUserId, userDataDir } from "./users.ts"

/**
 * Shared device data root. This is where app-level state such as app.sqlite,
 * shared integrations, user playbook definitions, and overlays live.
 */
export const CLARA_DATA_DIR = CLARA_DIR

const HOME_DIR = homedir()
const PLAYBOOK_ID_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/
const PLAYBOOK_CWD_RE = /\bPlaybook_CWD\(\s*(?:(['"])([^'"]+)\1)?\s*\)/g
const PLAYBOOK_CWD_CALL_RE = /\bPlaybook_CWD\s*\(/
const PLAYBOOK_CWD_PLACEHOLDER_RE = /\bPLAYBOOK_CWD\b/g
const PLAYBOOK_CWD_PLACEHOLDER_CALL_RE = /\bPLAYBOOK_CWD\s*\(/

export interface PathExpansionContext {
	workspace?: string
	playbookId?: string
	playbookCwd?: string
	playbookCwdResolver?: (playbookId: string) => string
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
 * - `PLAYBOOK_CWD` to the current playbook working directory when a playbook id is set
 * - `Playbook_CWD()` to the current playbook working directory when a playbook id is set
 * - `Playbook_CWD("playbook-id")` to another playbook's default working directory
 */
export function expandPath(s: string, context: string | PathExpansionContext = defaultWorkspace()): string {
	const resolved = normalizePathContext(context)
	return expandBasePath(expandPlaybookCwdPath(s, resolved))
}

export function expandBasePath(s: string): string {
	return s
		.replace(/@\/tasks(?=\/|$)/g, "@/playbooks")
		.replace(/@\//g, `${CLARA_DIR}/`)
		.replace(/~\//g, `${HOME_DIR}/`)
}

export function expandPlaybookCwdPath(s: string, context: string | PathExpansionContext): string {
	const resolved = normalizePathContext(context)
	const canonical = s.replace(/\bTask_CWD\s*\(/g, "Playbook_CWD(").replace(/(?<![$\w{])TASK_CWD\b/g, "PLAYBOOK_CWD")
	let expanded = canonical.replace(
		PLAYBOOK_CWD_RE,
		(_match, _quote: string | undefined, explicitPlaybookId: string | undefined) =>
			playbookCwdDir(explicitPlaybookId ?? requirePlaybookContext(resolved.playbookId), resolved),
	)
	expanded = expanded.replace(PLAYBOOK_CWD_PLACEHOLDER_RE, (match: string, offset: number, input: string) => {
		if (isShellEnvPlaybookCwd(input, offset)) return match
		if (input[offset + match.length] === "(") return match
		return playbookCwdDir(requirePlaybookContext(resolved.playbookId), resolved)
	})
	if (PLAYBOOK_CWD_CALL_RE.test(expanded) || PLAYBOOK_CWD_PLACEHOLDER_CALL_RE.test(expanded)) {
		throw new Error(
			'Malformed playbook cwd shorthand. Use PLAYBOOK_CWD, Playbook_CWD(), or Playbook_CWD("playbook-id").',
		)
	}
	return expanded
}

/**
 * Recursively apply `expandPath` to every string inside a value. Walks
 * arrays and plain objects; leaves other types untouched. Used to pre-
 * process tool-call arguments so any string field — `path`, `cwd`,
 * `command`, MCP-server-specific params — picks up the substitution
 * without per-tool schema knowledge.
 */
export function expandPaths<T>(value: T, context: string | PathExpansionContext = defaultWorkspace()): T {
	if (typeof value === "string") {
		return expandPath(value, context) as T
	}
	if (Array.isArray(value)) {
		return (value as unknown[]).map((v) => expandPaths(v, context)) as T
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {}
		for (const [k, v] of Object.entries(value)) {
			out[k] = expandPaths(v, context)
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
	const workspace = expandPath(rawWorkspace, { workspace: defaultWorkspace() })
	const rest = expandPaths(settings, { workspace })
	return { ...rest, workspace }
}

export function defaultPlaybookCwd(playbookId: string): string {
	return join(PLAYBOOKS_DIR, "artifacts", validatePlaybookId(playbookId))
}

export function resolvePlaybookCwd(playbookId: string, cwd?: string): string {
	const id = validatePlaybookId(playbookId)
	const migratedCwd = cwd?.replace(join(dirname(PLAYBOOKS_DIR), "tasks") + "/", PLAYBOOKS_DIR + "/")
	const compatibleCwd = migratedCwd
		?.replace(/@\/tasks(?=\/|$)/g, "@/playbooks")
		.replace(/\{\{\s*task-id\s*\}\}/g, "{{playbook-id}}")
	const raw = (firstNonEmpty(compatibleCwd) ?? "@/playbooks/artifacts/{{playbook-id}}").replace(
		/\{\{\s*playbook-id\s*\}\}/g,
		id,
	)
	return expandPath(raw, { playbookId: id, playbookCwd: defaultPlaybookCwd(id) })
}

export async function ensurePlaybookWorkspace(cwd: string): Promise<void> {
	await mkdir(join(cwd, ".work"), { recursive: true })
}

export function valueUsesPlaybookCwd(value: unknown): boolean {
	if (typeof value === "string") return PLAYBOOK_CWD_CALL_RE.test(value) || stringUsesPlaybookCwdPlaceholder(value)
	if (Array.isArray(value)) return value.some((item) => valueUsesPlaybookCwd(item))
	if (value !== null && typeof value === "object") {
		return Object.values(value).some((item) => valueUsesPlaybookCwd(item))
	}
	return false
}

function stringUsesPlaybookCwdPlaceholder(value: string): boolean {
	for (const match of value.matchAll(PLAYBOOK_CWD_PLACEHOLDER_RE)) {
		if (match.index === undefined) continue
		if (!isShellEnvPlaybookCwd(value, match.index)) return true
	}
	return false
}

function isShellEnvPlaybookCwd(value: string, offset: number): boolean {
	return value[offset - 1] === "$" || (value[offset - 1] === "{" && value[offset - 2] === "$")
}

function normalizePathContext(context: string | PathExpansionContext): PathExpansionContext {
	return typeof context === "string" ? { workspace: context } : context
}

function requirePlaybookContext(playbookId: string | undefined): string {
	if (!playbookId)
		throw new Error(
			'PLAYBOOK_CWD and Playbook_CWD() require a playbook execution context; use Playbook_CWD("playbook-id") for a named playbook cwd',
		)
	return playbookId
}

function playbookCwdDir(playbookId: string, context: PathExpansionContext): string {
	const id = validatePlaybookId(playbookId)
	if (id === context.playbookId && context.playbookCwd) return context.playbookCwd
	if (context.playbookCwdResolver) return context.playbookCwdResolver(id)
	return defaultPlaybookCwd(id)
}

function validatePlaybookId(playbookId: string): string {
	const id = playbookId.trim()
	if (!PLAYBOOK_ID_RE.test(id)) {
		throw new Error("Playbook_CWD playbook id must use lowercase letters, numbers, dots, underscores, or dashes")
	}
	return id
}
