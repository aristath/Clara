import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { llmString } from "../llm/strings"

export const HEARTBEAT_FILE_PATH = join(CLARA_DIR, "HEARTBEAT.md")
export const MAX_HEARTBEAT_BYTES = 32 * 1024

export function defaultHeartbeatInstructions(): string {
	return `${llmString("autonomy.heartbeat_default").trim()}\n`
}

/** Ensure the user-editable heartbeat file is visible in Clara Files. */
export async function ensureHeartbeatFile(path = HEARTBEAT_FILE_PATH): Promise<void> {
	await mkdir(dirname(path), { recursive: true })
	try {
		await writeFile(path, defaultHeartbeatInstructions(), { encoding: "utf8", flag: "wx", mode: 0o600 })
	} catch (err) {
		if (!isFileExistsError(err)) throw err
	}
}

/** Read the user-editable file without changing its formatting. */
export async function readHeartbeatFile(path = HEARTBEAT_FILE_PATH): Promise<string> {
	let content: string
	try {
		content = await readFile(path, "utf8")
	} catch (err) {
		if (isMissingFileError(err)) return ""
		throw err
	}
	if (Buffer.byteLength(content, "utf8") > MAX_HEARTBEAT_BYTES) {
		throw new Error(`HEARTBEAT.md exceeds the ${MAX_HEARTBEAT_BYTES}-byte limit`)
	}
	return content
}

/** Persist recurring instructions while preserving the prompt-injection size bound. */
export async function writeHeartbeatFile(content: string, path = HEARTBEAT_FILE_PATH): Promise<void> {
	if (Buffer.byteLength(content, "utf8") > MAX_HEARTBEAT_BYTES) {
		throw new Error(`HEARTBEAT.md exceeds the ${MAX_HEARTBEAT_BYTES}-byte limit`)
	}
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, content, { encoding: "utf8", mode: 0o600 })
}

/** Load the recurring instructions for a generic autonomy turn. */
export async function loadHeartbeatInstructions(path = HEARTBEAT_FILE_PATH): Promise<string> {
	return (await readHeartbeatFile(path)).trim()
}

function isMissingFileError(err: unknown): boolean {
	return hasErrorCode(err, "ENOENT")
}

function isFileExistsError(err: unknown): boolean {
	return hasErrorCode(err, "EEXIST")
}

function hasErrorCode(err: unknown, code: string): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === code
}
