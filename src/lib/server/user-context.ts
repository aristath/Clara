import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export const ASSISTANT_DIR = join(homedir(), ".assistant")
export const SHARED_DIR = join(ASSISTANT_DIR, "shared")
export const USERS_DIR = join(ASSISTANT_DIR, "users")
export const DEFAULT_USER_ID = sanitizeUserId(process.env.ASSISTANT_DEFAULT_USER || "user-1")

const storage = new AsyncLocalStorage<string>()

export interface UserProfile {
	id: string
	label: string
}

export function sanitizeUserId(value: string): string {
	const cleaned = value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
	return cleaned || "user"
}

export function currentUserId(): string {
	return storage.getStore() ?? DEFAULT_USER_ID
}

export function runWithUserContext<T>(userId: string, fn: () => T): T {
	return storage.run(sanitizeUserId(userId), fn)
}

export function userDataDir(userId = currentUserId()): string {
	return join(USERS_DIR, sanitizeUserId(userId))
}

export function userSettingsPath(userId = currentUserId()): string {
	return join(userDataDir(userId), "settings.json")
}

export function ensureUserDir(userId = currentUserId()): string {
	const dir = userDataDir(userId)
	mkdirSync(dir, { recursive: true })
	return dir
}

export async function loadProfiles(): Promise<UserProfile[]> {
	const configured = await loadConfiguredProfiles()
	const discovered = await discoverProfiles()
	const byId = new Map<string, UserProfile>()
	for (const profile of [...configured, ...discovered, { id: DEFAULT_USER_ID, label: labelFromUserId(DEFAULT_USER_ID) }]) {
		byId.set(profile.id, profile)
	}
	return [...byId.values()].sort((a, b) => a.label.localeCompare(b.label))
}

export async function saveProfiles(profiles: UserProfile[]): Promise<void> {
	mkdirSync(SHARED_DIR, { recursive: true })
	await writeFile(join(SHARED_DIR, "users.json"), JSON.stringify({ users: profiles }, null, 2), "utf-8")
}

export function labelFromUserId(userId: string): string {
	return userId.split(/[-_]/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ") || userId
}

async function loadConfiguredProfiles(): Promise<UserProfile[]> {
	try {
		const raw = JSON.parse(await readFile(join(SHARED_DIR, "users.json"), "utf-8")) as Record<string, unknown>
		const users = Array.isArray(raw.users) ? raw.users : []
		return users
			.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object")
			.map((entry) => {
				const id = sanitizeUserId(String(entry.id ?? ""))
				const label = typeof entry.label === "string" && entry.label.trim() ? entry.label.trim() : labelFromUserId(id)
				return { id, label }
			})
	} catch {
		return []
	}
}

async function discoverProfiles(): Promise<UserProfile[]> {
	try {
		const entries = await readdir(USERS_DIR, { withFileTypes: true })
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const id = sanitizeUserId(entry.name)
				return { id, label: labelFromUserId(id) }
			})
	} catch {
		return []
	}
}
