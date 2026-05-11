import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { errorCode } from "$lib/errors"
import { currentUserId, userDataDir } from "./users"

function identityDir(userId: string = currentUserId()): string {
	return join(userDataDir(userId), "identity")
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
	const dir = identityDir(userId)
	const [soul, user] = await Promise.all([readOrEmpty(join(dir, "SOUL.md")), readOrEmpty(join(dir, "USER.md"))])
	return { soul, user }
}

export async function saveIdentity(identity: Identity, userId: string = currentUserId()): Promise<void> {
	const dir = identityDir(userId)
	await mkdir(dir, { recursive: true })
	await Promise.all([
		writeFile(join(dir, "SOUL.md"), identity.soul, "utf-8"),
		writeFile(join(dir, "USER.md"), identity.user, "utf-8"),
	])
}
