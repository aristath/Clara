import { AsyncLocalStorage } from "node:async_hooks"
import { mkdirSync } from "node:fs"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { firstNonEmpty } from "@clara/shared"
import type { UserProfile } from "$lib/types/user"
import { GLOBAL_PLAYBOOK_USER_ID, SHARED_DIR, USERS_DIR } from "./paths.ts"

export const DEFAULT_USER_ID = sanitizeUserId(
	firstNonEmpty(process.env.CLARA_USER_ID, process.env.CLARA_DEFAULT_USER) ?? "user-1",
)

const storage = new AsyncLocalStorage<string>()

export interface StoredUserProfile extends UserProfile {
	pinHash?: string
	pinSalt?: string
}

export function sanitizeUserId(value: string): string {
	const cleaned = cleanUserId(value)
	return cleaned || "user"
}

export function requireUserId(value: string, field = "user id"): string {
	const cleaned = cleanUserId(value)
	if (!cleaned) throw new Error(`${field} is required`)
	return cleaned
}

function cleanUserId(value: string): string {
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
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
	return (await loadProfileRecords()).map(publicProfile)
}

export async function loadProfileRecords(): Promise<StoredUserProfile[]> {
	const configured = await loadConfiguredProfiles()
	const discovered = await discoverProfiles()
	const byId = new Map<string, StoredUserProfile>()
	for (const profile of [
		{ id: DEFAULT_USER_ID, label: labelFromUserId(DEFAULT_USER_ID) },
		...discovered,
		...configured,
	]) {
		if (isReservedUserId(profile.id)) continue
		byId.set(profile.id, profile)
	}
	return [...byId.values()].sort((a, b) => a.label.localeCompare(b.label))
}

/** Internal scopes own shared state but must never become login profiles. */
export function isReservedUserId(userId: string): boolean {
	return sanitizeUserId(userId) === GLOBAL_PLAYBOOK_USER_ID
}

export async function saveProfiles(profiles: UserProfile[]): Promise<void> {
	const existing = new Map((await loadProfileRecords()).map((profile) => [profile.id, profile]))
	const next = profiles.map((profile) => {
		const current = existing.get(profile.id)
		return {
			...current,
			id: profile.id,
			label: profile.label,
		}
	})
	await saveProfileRecords(next)
}

export async function saveProfileRecords(profiles: StoredUserProfile[]): Promise<void> {
	mkdirSync(SHARED_DIR, { recursive: true })
	await writeFile(join(SHARED_DIR, "users.json"), JSON.stringify({ users: profiles }, null, 2), "utf-8")
}

export function labelFromUserId(userId: string): string {
	return (
		userId
			.split(/[-_]/)
			.filter(Boolean)
			.map((part) => part[0].toUpperCase() + part.slice(1))
			.join(" ") || userId
	)
}

function publicProfile(profile: StoredUserProfile): UserProfile {
	return { id: profile.id, label: profile.label }
}

async function loadConfiguredProfiles(): Promise<StoredUserProfile[]> {
	try {
		const raw = JSON.parse(await readFile(join(SHARED_DIR, "users.json"), "utf-8")) as Record<string, unknown>
		if (raw.users === undefined) return []
		if (!Array.isArray(raw.users)) throw new Error("users.json users must be an array")
		return raw.users.map((entry, index) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
				throw new Error(`users.json users[${index}] must be an object`)
			}
			const rawEntry = entry as Record<string, unknown>
			if (typeof rawEntry.id !== "string") throw new Error(`users.json users[${index}].id must be a string`)
			const id = requireUserId(rawEntry.id, `users.json users[${index}].id`)
			const rawLabel = rawEntry.label
			if (rawLabel !== undefined && typeof rawLabel !== "string") {
				throw new Error(`users.json users[${index}].label must be a string`)
			}
			const pinHash = optionalString(rawEntry.pinHash, `users.json users[${index}].pinHash`)
			const pinSalt = optionalString(rawEntry.pinSalt, `users.json users[${index}].pinSalt`)
			const label = rawLabel?.trim() ? rawLabel.trim() : labelFromUserId(id)
			return {
				id,
				label,
				...(pinHash ? { pinHash } : {}),
				...(pinSalt ? { pinSalt } : {}),
			}
		})
	} catch (err) {
		if (isMissingPathError(err)) return []
		throw err
	}
}

function optionalString(value: unknown, field: string): string | undefined {
	if (value === undefined) return undefined
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	return value
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}

async function discoverProfiles(): Promise<StoredUserProfile[]> {
	try {
		const entries = await readdir(USERS_DIR, { withFileTypes: true })
		return entries
			.filter((entry) => entry.isDirectory())
			.map((entry) => {
				const id = sanitizeUserId(entry.name)
				return { id, label: labelFromUserId(id) }
			})
	} catch (err) {
		if (isMissingPathError(err)) return []
		throw err
	}
}
