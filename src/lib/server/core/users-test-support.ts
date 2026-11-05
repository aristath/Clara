// Fixture seeding only. Production callers use the Go application owner.
import { authCall } from "./auth-engine"
import { currentUserId, sanitizeUserId } from "./users"
import type { UserProfile } from "$lib/types/user"
export * from "./users"
export function ensureUserDir(userId = currentUserId()): string {
	return authCall("ensureUserDir", { user: sanitizeUserId(userId) })
}
export async function saveProfiles(profiles: UserProfile[]): Promise<void> {
	await Promise.resolve(authCall<void>("saveProfiles", { profiles }))
}
