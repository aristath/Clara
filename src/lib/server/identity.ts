import { readFile, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"

const IDENTITY_DIR = join(homedir(), ".assistant", "identity")
const SOUL_PATH = join(IDENTITY_DIR, "SOUL.md")
const USER_PATH = join(IDENTITY_DIR, "USER.md")

export interface Identity {
	soul: string
	user: string
}

async function readOrEmpty(path: string): Promise<string> {
	try {
		return await readFile(path, "utf-8")
	} catch (err: any) {
		if (err.code === "ENOENT") return ""
		throw err
	}
}

export async function loadIdentity(): Promise<Identity> {
	const [soul, user] = await Promise.all([readOrEmpty(SOUL_PATH), readOrEmpty(USER_PATH)])
	return { soul, user }
}

export async function saveIdentity(identity: Identity): Promise<void> {
	await mkdir(IDENTITY_DIR, { recursive: true })
	await Promise.all([
		writeFile(SOUL_PATH, identity.soul, "utf-8"),
		writeFile(USER_PATH, identity.user, "utf-8"),
	])
}
