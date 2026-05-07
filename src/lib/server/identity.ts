import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { errorCode } from "$lib/errors"
import { userDataDir } from "./user-context"

function identityDir(): string {
	return join(userDataDir(), "identity")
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

export async function loadIdentity(): Promise<Identity> {
	const dir = identityDir()
	const [soul, user] = await Promise.all([readOrEmpty(join(dir, "SOUL.md")), readOrEmpty(join(dir, "USER.md"))])
	return { soul, user }
}

export async function saveIdentity(identity: Identity): Promise<void> {
	const dir = identityDir()
	await mkdir(dir, { recursive: true })
	await Promise.all([
		writeFile(join(dir, "SOUL.md"), identity.soul, "utf-8"),
		writeFile(join(dir, "USER.md"), identity.user, "utf-8"),
	])
}
