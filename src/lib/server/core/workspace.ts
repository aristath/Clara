import { mkdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { Settings } from "$lib/types/settings"
import { firstNonEmpty } from "@clara/shared"
import { CLARA_DIR, TASKS_DIR } from "./paths.ts"
import { currentUserId, userDataDir } from "./users.ts"

/**
 * Shared device data root. This is where app-level state such as app.sqlite,
 * shared integrations, user task definitions, and overlays live.
 */
export const CLARA_DATA_DIR = CLARA_DIR

const HOME_DIR = homedir()
const TASK_ID_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/
const TASK_CWD_RE = /\bTask_CWD\(\s*(?:(['"])([^'"]+)\1)?\s*\)/g
const TASK_CWD_CALL_RE = /\bTask_CWD\s*\(/
const TASK_CWD_PLACEHOLDER_RE = /\bTASK_CWD\b/g
const TASK_CWD_PLACEHOLDER_CALL_RE = /\bTASK_CWD\s*\(/

export interface PathExpansionContext {
	workspace?: string
	taskId?: string
	taskCwd?: string
	taskCwdResolver?: (taskId: string) => string
}

export function defaultWorkspaceForUser(userId: string = currentUserId()): string {
	return userDataDir(userId)
}

export function defaultWorkspace(): string {
	return defaultWorkspaceForUser()
}

/**
 * Expand path shorthands inside a string:
 * - `@/foo` to Clara's shared data root (`~/.clara/foo`)
 * - `~/foo` to the OS home directory
 * - `TASK_CWD` to the current task working directory when a task id is set
 * - `Task_CWD()` to the current task working directory when a task id is set
 * - `Task_CWD("task-id")` to another task's default working directory
 */
export function expandPath(s: string, context: string | PathExpansionContext = defaultWorkspace()): string {
	const resolved = normalizePathContext(context)
	return expandBasePath(expandTaskCwdPath(s, resolved))
}

export function expandBasePath(s: string): string {
	return s.replace(/@\//g, `${CLARA_DIR}/`).replace(/~\//g, `${HOME_DIR}/`)
}

export function expandTaskCwdPath(s: string, context: string | PathExpansionContext): string {
	const resolved = normalizePathContext(context)
	let expanded = s.replace(TASK_CWD_RE, (_match, _quote: string | undefined, explicitTaskId: string | undefined) =>
		taskCwdDir(explicitTaskId ?? requireTaskContext(resolved.taskId), resolved),
	)
	expanded = expanded.replace(TASK_CWD_PLACEHOLDER_RE, (match: string, offset: number, input: string) => {
		if (isShellEnvTaskCwd(input, offset)) return match
		if (input[offset + match.length] === "(") return match
		return taskCwdDir(requireTaskContext(resolved.taskId), resolved)
	})
	if (TASK_CWD_CALL_RE.test(expanded) || TASK_CWD_PLACEHOLDER_CALL_RE.test(expanded)) {
		throw new Error('Malformed task cwd shorthand. Use TASK_CWD, Task_CWD(), or Task_CWD("task-id").')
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

export function defaultTaskCwd(taskId: string): string {
	return join(TASKS_DIR, "artifacts", validateTaskId(taskId))
}

export function resolveTaskCwd(taskId: string, cwd?: string): string {
	const id = validateTaskId(taskId)
	const raw = (firstNonEmpty(cwd) ?? "@/tasks/artifacts/{{task-id}}").replace(/\{\{\s*task-id\s*\}\}/g, id)
	return expandPath(raw, { taskId: id, taskCwd: defaultTaskCwd(id) })
}

export async function ensureTaskWorkspace(cwd: string): Promise<void> {
	await mkdir(join(cwd, ".work"), { recursive: true })
}

export function valueUsesTaskCwd(value: unknown): boolean {
	if (typeof value === "string") return TASK_CWD_CALL_RE.test(value) || stringUsesTaskCwdPlaceholder(value)
	if (Array.isArray(value)) return value.some((item) => valueUsesTaskCwd(item))
	if (value !== null && typeof value === "object") {
		return Object.values(value).some((item) => valueUsesTaskCwd(item))
	}
	return false
}

function stringUsesTaskCwdPlaceholder(value: string): boolean {
	for (const match of value.matchAll(TASK_CWD_PLACEHOLDER_RE)) {
		if (match.index === undefined) continue
		if (!isShellEnvTaskCwd(value, match.index)) return true
	}
	return false
}

function isShellEnvTaskCwd(value: string, offset: number): boolean {
	return value[offset - 1] === "$" || (value[offset - 1] === "{" && value[offset - 2] === "$")
}

function normalizePathContext(context: string | PathExpansionContext): PathExpansionContext {
	return typeof context === "string" ? { workspace: context } : context
}

function requireTaskContext(taskId: string | undefined): string {
	if (!taskId)
		throw new Error(
			'TASK_CWD and Task_CWD() require a task execution context; use Task_CWD("task-id") for a named task cwd',
		)
	return taskId
}

function taskCwdDir(taskId: string, context: PathExpansionContext): string {
	const id = validateTaskId(taskId)
	if (id === context.taskId && context.taskCwd) return context.taskCwd
	if (context.taskCwdResolver) return context.taskCwdResolver(id)
	return defaultTaskCwd(id)
}

function validateTaskId(taskId: string): string {
	const id = taskId.trim()
	if (!TASK_ID_RE.test(id)) {
		throw new Error("Task_CWD task id must use lowercase letters, numbers, dots, underscores, or dashes")
	}
	return id
}
