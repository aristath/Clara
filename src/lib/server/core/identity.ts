import type {
	Identity,
	IdentityTarget,
	IdentityVersion,
	SoulDefinition,
	SoulMode,
	ToolPermissionProfileId,
} from "@clara/shared"
import { currentUserId } from "./users.ts"
import { USERS_DIR } from "./paths.ts"
import { appRoot } from "./app-root.ts"
import { join } from "node:path"
import { identityCall, identityMutation, identityMutations, IdentityConflictError } from "./identity-engine.ts"

export type { Identity, IdentityTarget, IdentityVersion }
export { IdentityConflictError }

export function identityOwner(target: IdentityTarget, userId = currentUserId()): string {
	return identityCall("owner", { target }, userId)
}
export function identityDirectory(target: IdentityTarget, userId = currentUserId(), usersRoot = USERS_DIR): string {
	return identityCall("directory", { target }, userId, usersRoot)
}
export function nextIdentityVersion(target: IdentityTarget, userId = currentUserId()): number {
	return identityCall("next", { target }, userId)
}
export function listIdentityVersions(target: IdentityTarget, userId = currentUserId()): IdentityVersion[] {
	return identityCall("list", { target }, userId)
}
export function readIdentity(target: IdentityTarget, userId = currentUserId()): IdentityVersion | null {
	return identityCall("read", { target }, userId)
}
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
export async function saveIdentity(
	target: IdentityTarget,
	content: string,
	expectedVersion: number,
	userId = currentUserId(),
	force = false,
): Promise<IdentityVersion> {
	return identityMutation("save", { target, content, expected: expectedVersion, force }, userId)
}
export async function saveIdentities(
	edits: { soul?: string | SoulDefinition; user?: string },
	expectedVersions: Partial<Record<IdentityTarget, number>>,
	userId = currentUserId(),
): Promise<Partial<Record<IdentityTarget, number>>> {
	const targets = (["soul", "user"] as const).filter((target) => edits[target] !== undefined)
	const saved = await identityMutations<IdentityVersion>(
		targets.map((target) => {
			const value = edits[target]
			const text = typeof value === "string"
			return {
				action: text ? "save" : "save-definition",
				args: { target, [text ? "content" : "definition"]: value, expected: expectedVersions[target] },
			}
		}),
		userId,
	)
	return Object.fromEntries(targets.map((target, i) => [target, saved[i].version]))
}
export async function seedSoul(userId = currentUserId(), onDeferred?: () => void): Promise<void> {
	try {
		await identityMutation("seed", { seedPath: join(appRoot(), "data", "soul-seed.md") }, userId, onDeferred)
	} catch (error) {
		if (!(error instanceof IdentityConflictError)) throw error
	}
}
export async function restoreIdentity(
	target: IdentityTarget,
	version: number,
	expectedVersion: number,
	userId = currentUserId(),
): Promise<IdentityVersion> {
	return identityMutation("restore", { target, version, expected: expectedVersion }, userId)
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
export async function saveSoulDefinition(
	value: SoulDefinition,
	expectedVersion: number,
	userId = currentUserId(),
	force = false,
): Promise<IdentityVersion> {
	return identityMutation("save-definition", { definition: value, expected: expectedVersion, force }, userId)
}
export function identitySnapshot(userId = currentUserId()): Identity & {
	versions: Record<IdentityTarget, number>
	nextVersions: Record<IdentityTarget, number>
} {
	return identityCall("snapshot", {}, userId)
}
export function assertIdentityFileAccess(path: string, write = false, profile?: ToolPermissionProfileId): void {
	identityCall("access", { path, write, profile })
}
