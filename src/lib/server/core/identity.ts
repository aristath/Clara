import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { errorCode } from "$lib/errors"
import { IDENTITY_DIR } from "./paths"
import { currentUserId, userDataDir } from "./users"

function userIdentityDir(userId: string = currentUserId()): string {
	return join(userDataDir(userId), "identity")
}

export function identityPaths(userId: string = currentUserId()): { soul: string; user: string } {
	return {
		soul: join(IDENTITY_DIR, "SOUL.md"),
		user: join(userIdentityDir(userId), "USER.md"),
	}
}

export interface Identity {
	soul: string
	user: string
}

async function readOrEmpty(path: string): Promise<string> {
	try {
		return await readFile(path, "utf-8")
	} catch (err: unknown) {
		if (errorCode(err) === "ENOENT") return ""
		throw err
	}
}

export async function loadIdentity(userId: string = currentUserId()): Promise<Identity> {
	const paths = identityPaths(userId)
	const [soul, user] = await Promise.all([readOrEmpty(paths.soul), readOrEmpty(paths.user)])
	return { soul, user }
}

export async function saveIdentity(identity: Identity, userId: string = currentUserId()): Promise<void> {
	const paths = identityPaths(userId)
	await Promise.all([
		mkdir(IDENTITY_DIR, { recursive: true }),
		mkdir(userIdentityDir(userId), { recursive: true }),
	])
	await Promise.all([
		writeFile(paths.soul, identity.soul, "utf-8"),
		writeFile(paths.user, identity.user, "utf-8"),
	])
}
