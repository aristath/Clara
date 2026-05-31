import { getAppHandle } from "./app-db/index.ts"
import type { IdentityVersion } from "./app-db/identity-store.ts"
import { CLARA_SCOPE_ID } from "./paths"
import { currentUserId } from "./users"

export type { IdentityVersion }

/** Latest content for an identity key, or "" if it has none. */
export function getIdentity(key: string): string {
	return getAppHandle().getIdentityContent(key)
}

/** Append a new version for an identity key. */
export function saveIdentity(key: string, content: string): void {
	getAppHandle().insertIdentityVersion(key, content)
}

/** All versions of an identity key, newest first. */
export function listIdentityVersions(key: string): IdentityVersion[] {
	return getAppHandle().listIdentityVersions(key)
}

/** Restore an earlier version by re-saving its content as the newest version. */
export function restoreIdentity(key: string, version: number): void {
	const content = getAppHandle().getIdentityVersionContent(key, version)
	if (content === null) throw new Error(`identity ${key} has no version ${version}`)
	saveIdentity(key, content)
}

export interface Identity {
	soul: string
	user: string
}

/** Reader for chat/autonomy: composes Clara's self-identity with the active user's identity. */
export function loadIdentity(userId: string = currentUserId()): Identity {
	return { soul: getIdentity(CLARA_SCOPE_ID), user: getIdentity(userId) }
}

/** Writer for the identity web editor: stores both the shared soul and the active user's identity. */
export function saveIdentityPair(identity: Identity, userId: string = currentUserId()): void {
	saveIdentity(CLARA_SCOPE_ID, identity.soul)
	saveIdentity(userId, identity.user)
}
