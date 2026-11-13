import type {
	Identity,
	IdentityTarget,
	IdentityVersion,
	SoulMode,
	ToolPermissionProfileId,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { currentUserId } from "./users.ts"
import { identityCall, identityMutation, IdentityConflictError } from "./identity-engine.ts"

export type { Identity, IdentityTarget, IdentityVersion }
export { IdentityConflictError }

export function getIdentity(target: IdentityTarget, userId = currentUserId()): string {
	try {
		return identityCall("get", { target }, userId)
	} catch (error) {
		console.warn(
			"Identity unavailable; conversation continues:",
			error instanceof Error ? error.message : String(error),
		)
		return ""
	}
}
export async function seedSoul(userId = currentUserId(), onDeferred?: () => void): Promise<void> {
	try {
		await identityMutation("seed", {}, userId, onDeferred)
	} catch (error) {
		if (!(error instanceof IdentityConflictError)) throw error
	}
}
export function loadIdentity(userId = currentUserId(), mode: SoulMode = "chat"): Identity {
	try {
		return identityCall("load", { mode }, userId)
	} catch (error) {
		console.warn(
			"SOUL unavailable; conversation continues:",
			error instanceof Error ? error.message : String(error),
		)
		return { soul: "", user: getIdentity("user", userId) }
	}
}
export function assertIdentityFileAccess(path: string, write = false, profile?: ToolPermissionProfileId): void {
	identityCall("access", { path, write, profile })
}
