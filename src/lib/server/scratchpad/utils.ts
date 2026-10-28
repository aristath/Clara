import { randomUUID } from "node:crypto"
import { mkdir, rename, rm, writeFile } from "node:fs/promises"
import { dirname } from "node:path"

export async function atomicWriteFile(path: string, content: string) {
	await mkdir(dirname(path), { recursive: true })
	const tmp = `${path}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
	try {
		await writeFile(tmp, content, "utf-8")
		await rename(tmp, path)
	} catch (err) {
		await rm(tmp, { force: true }).catch(() => undefined)
		throw err
	}
}

export { clampInt } from "../records.ts"

export function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}
