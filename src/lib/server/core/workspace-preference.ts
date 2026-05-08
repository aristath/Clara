import { homedir } from "node:os"
import { join, normalize } from "node:path"

const HOME_DIR = homedir()
const LEGACY_SHARED_WORKSPACE = join(HOME_DIR, ".assistant")

export function normalizeWorkspacePreference(value: string, defaultValue: string): string {
	const trimmed = value.trim()
	if (!trimmed) return defaultValue
	if (isLegacySharedWorkspace(trimmed)) return defaultValue
	return trimmed
}

export function isLegacySharedWorkspace(value: string): boolean {
	return normalizePath(expandHome(value.trim())) === normalizePath(LEGACY_SHARED_WORKSPACE)
}

function expandHome(value: string): string {
	return value.replace(/^~(?=\/|$)/, HOME_DIR)
}

function normalizePath(value: string): string {
	return normalize(value).replace(/\/+$/, "")
}
