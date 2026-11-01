import { sanitizeUserId } from "./user-id.ts"
export { sanitizeUserId, requireUserId } from "./user-id.ts"
import runtime from "./runtime-config.ts"
import { authCall } from "./auth-engine.ts"
import { AsyncLocalStorage } from "node:async_hooks"
import { join } from "node:path"
import type { UserProfile } from "$lib/types/user"
import { CLARA_DIR, GLOBAL_PLAYBOOK_USER_ID, SHARED_DIR, USERS_DIR } from "./paths.ts"

export const DEFAULT_USER_ID = sanitizeUserId(runtime.server.defaultUserId)

const storage = new AsyncLocalStorage<string>()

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

function profileContext() {
	return { root: CLARA_DIR, sharedRoot: SHARED_DIR, usersRoot: USERS_DIR }
}
export function ensureUserDir(userId = currentUserId()): string {
	return authCall("ensureUserDir", { user: sanitizeUserId(userId) }, profileContext())
}
export async function loadProfiles(): Promise<UserProfile[]> {
	return authCall("profiles", {}, profileContext())
}
/** Internal scopes own shared state but must never become login profiles. */
export function isReservedUserId(userId: string): boolean {
	return sanitizeUserId(userId) === GLOBAL_PLAYBOOK_USER_ID
}
export async function saveProfiles(profiles: UserProfile[]): Promise<void> {
	await Promise.resolve(authCall<void>("saveProfiles", { profiles }, profileContext()))
}
