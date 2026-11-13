import type {
	Identity,
	IdentityTarget,
	IdentityVersion,
	SoulDefinition,
} from "../../../../apps/clara-ui/src/browser/index.js"
import { domainAPI } from "../../../server/test-domain-api.ts"
import { currentUserId } from "./users.ts"
import { identityCall, identityMutation } from "./identity-engine.ts"

export * from "./identity.ts"

export { domainAPI }

export function readIdentity(target: IdentityTarget, userId = currentUserId()): IdentityVersion | null {
	return identityCall("read", { target }, userId)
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

export async function saveSoulDefinition(
	value: SoulDefinition,
	expectedVersion: number,
	userId = currentUserId(),
	force = false,
): Promise<IdentityVersion> {
	return identityMutation("save-definition", { definition: value, expected: expectedVersion, force }, userId)
}

export async function restoreIdentity(
	target: IdentityTarget,
	version: number,
	expectedVersion: number,
	user = currentUserId(),
): Promise<IdentityVersion> {
	await domainAPI("POST", "/api/identity/restore", { target, version, expectedVersion }, user)
	return readIdentity(target, user)!
}

export async function saveIdentities(
	edits: { soul?: string | SoulDefinition; user?: string },
	expectedVersions: Partial<Record<IdentityTarget, number>>,
	user = currentUserId(),
): Promise<Partial<Record<IdentityTarget, number>>> {
	return (
		await domainAPI<{ versions: Partial<Record<IdentityTarget, number>> }>(
			"PUT",
			"/api/identity",
			{ ...edits, expectedVersions },
			user,
		)
	).versions
}

export function identityDirectory(target: IdentityTarget, userId = currentUserId()): string {
	return identityCall("directory", { target }, userId)
}
export function nextIdentityVersion(target: IdentityTarget, userId = currentUserId()): number {
	return identityCall("next", { target }, userId)
}
export function listIdentityVersions(target: IdentityTarget, userId = currentUserId()): IdentityVersion[] {
	return identityCall("list", { target }, userId)
}
export function identitySnapshot(userId = currentUserId()): Identity & {
	versions: Record<IdentityTarget, number>
	nextVersions: Record<IdentityTarget, number>
} {
	return identityCall("snapshot", {}, userId)
}
