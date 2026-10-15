import { createHash } from "node:crypto"
import { closeSync, constants, fsyncSync, fstatSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { currentUserId, userDataDir } from "../core/users.ts"
import { object, onlyKeys, text, validateAccounts, verifyAccounts, type OriginalAccount } from "./accounts.ts"
import type { FileChatStore } from "../chat/file-store.ts"

interface EventDate {
	description: string
	start?: string
	end?: string
}
export interface MemoryMetadata {
	title: string
	retelling?: string
	event_date?: EventDate
	people: string[]
	activities: string[]
	topics: string[]
	tags: string[]
}
export interface MemoryReceipt {
	id: string
	title: string
	path: string
	recorded_at: string
	replayed: boolean
	warnings?: string[]
}

/** Targeted guard for the reported Greek-output failure; not a general English-language detector. */
function generatedText(value: unknown, field: string): string {
	const result = text(value, field)
	if (/\p{Script=Greek}/u.test(result))
		throw new Error(
			`${field} must be written in English; use Latin spellings for names (Greek script is not allowed)`,
		)
	return result
}

function stringList(value: unknown, field: string): string[] {
	if (value === undefined) return []
	if (!Array.isArray(value)) throw new Error(`${field} must be an array`)
	return [...new Set(value.map((item, index) => generatedText(item, `metadata.${field}[${index}]`).trim()))]
}
function partialDate(value: unknown, field: string): string {
	const date = text(value, field)
	if (!/^\d{4}(?:-\d{2}(?:-\d{2})?)?$/.test(date)) throw new Error(`${field} must use YYYY, YYYY-MM or YYYY-MM-DD`)
	const full = date.length === 4 ? `${date}-01-01` : date.length === 7 ? `${date}-01` : date
	const parsed = new Date(`${full}T00:00:00Z`)
	if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== full)
		throw new Error(`${field} is not a valid date`)
	return date
}
export function validateMetadata(value: unknown): MemoryMetadata {
	const input = object(value, "metadata")
	onlyKeys(input, ["title", "retelling", "event_date", "people", "activities", "topics", "tags"], "metadata")
	const title = generatedText(input.title, "metadata.title").trim()
	if (/[\r\n]/.test(title)) throw new Error("title must be a single line")
	const metadata: MemoryMetadata = {
		title,
		people: stringList(input.people, "people"),
		activities: stringList(input.activities, "activities"),
		topics: stringList(input.topics, "topics"),
		tags: stringList(input.tags, "tags"),
	}
	if (input.retelling !== undefined) metadata.retelling = generatedText(input.retelling, "metadata.retelling")
	if (input.event_date !== undefined && input.event_date !== null) {
		const date = object(input.event_date, "event_date")
		onlyKeys(date, ["description", "start", "end"], "event_date")
		metadata.event_date = { description: generatedText(date.description, "metadata.event_date.description") }
		if (date.start !== undefined) metadata.event_date.start = partialDate(date.start, "event_date.start")
		if (date.end !== undefined) metadata.event_date.end = partialDate(date.end, "event_date.end")
		const { start, end } = metadata.event_date
		if (start && end && start > end && !start.startsWith(end)) throw new Error("event_date range is reversed")
	}
	metadata.tags.forEach((tag, index) => {
		if (tag !== tag.toLowerCase()) throw new Error(`metadata.tags[${index}] must be lowercase English`)
	})
	return metadata
}

export function legacyMemoriesDirectory(): string {
	return join(userDataDir(), "legacy", "memories")
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex")
}
/** Operation identity is scoped to the caller, not to text, title or source IDs. */
export function memoryId(captureId: string): string {
	return digest(`clara-legacy-memory-v1\0${currentUserId()}\0${captureId}`)
}

function originalSection(account: OriginalAccount, index: number): string {
	const runs = account.text.match(/`+/g) ?? []
	const fence = "`".repeat(runs.reduce((longest, run) => Math.max(longest, run.length + 1), 3))
	const attribution = account.source
		? `User message ${account.source.message_id}, part ${account.source.part}, conversation ${account.source.session_id}.`
		: "Supplied account; no verified chat source reference."
	// The added newline separates the closing fence; the account itself is never trimmed or rewritten.
	return `### Original account ${index + 1}\n\n${attribution}\n\n${fence}text\n${account.text}\n${fence}`
}

function renderMemory(
	id: string,
	recorded: string,
	captureHash: string,
	metadata: MemoryMetadata,
	accounts: OriginalAccount[],
): string {
	const { retelling: _retelling, ...fields } = metadata
	// JSON is a YAML subset, matching Clara's existing authoritative Markdown transcripts.
	const header = {
		format: 1,
		id,
		type: "memory",
		...fields,
		recorded_at: recorded,
		sources: accounts.flatMap(({ source }) => (source ? [source] : [])),
		capture_sha256: captureHash,
	}
	return `---\n${JSON.stringify(header, null, 2)}\n---\n${memoryBody(metadata, accounts)}`
}

export function memoryBody(metadata: MemoryMetadata, accounts: OriginalAccount[]): string {
	return `\n# ${metadata.title}\n\n## Original accounts — verbatim\n\n${accounts.map(originalSection).join("\n\n")}\n\n## Organized retelling — LLM-generated\n\n${metadata.retelling ?? "No retelling supplied."}\n`
}

export function prepareMemoryCapture(args: Record<string, unknown>) {
	onlyKeys(args, ["capture_id", "accounts", "metadata"], "memory input")
	const captureId = text(args.capture_id, "capture_id")
	if (captureId.length > 512 || [...captureId].some((character) => character.charCodeAt(0) < 32))
		throw new Error("Invalid capture_id")
	const accounts = validateAccounts(args.accounts)
	const metadata = validateMetadata(args.metadata)
	const id = memoryId(captureId)
	const captureHash = digest(JSON.stringify({ accounts, metadata }))
	return { accounts, metadata, id, captureHash }
}

export function saveMemory(args: Record<string, unknown>, files?: FileChatStore): MemoryReceipt {
	const { accounts, metadata, id, captureHash } = prepareMemoryCapture(args)
	const directory = legacyMemoriesDirectory()
	assertRealDirectory(directory)
	const path = join(directory, `${id}.md`)
	const existing = (): MemoryReceipt | null => {
		let fd: number
		try {
			fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
			throw error
		}
		try {
			if (!fstatSync(fd).isFile()) throw new Error("Memory record must be a regular file")
			const content = readFileSync(fd, "utf8")
			const header = /^---\n([\s\S]*?)\n---\n/.exec(content)
			if (!header) throw new Error("Existing memory has invalid frontmatter; it will not be overwritten")
			const record = object(JSON.parse(header[1]), "saved memory")
			if (
				record.id !== id ||
				record.capture_sha256 !== captureHash ||
				record.type !== "memory" ||
				record.format !== 1
			)
				throw new Error("Capture already exists with different content; it will not be overwritten")
			const title = text(record.title, "saved title")
			const recorded = text(record.recorded_at, "saved timestamp")
			if (content !== renderMemory(id, recorded, captureHash, metadata, accounts))
				throw new Error("Saved memory has changed; it will not be overwritten")
			// A retry also completes the durability flush if a crash followed publication.
			fsyncSync(fd)
			const directoryFd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
			try {
				fsyncSync(directoryFd)
			} finally {
				closeSync(directoryFd)
			}
			return { id, title, path, recorded_at: recorded, replayed: true }
		} finally {
			closeSync(fd)
		}
	}
	const replay = existing()
	if (replay) return replay
	verifyAccounts(accounts, files)
	const recorded = new Date().toISOString()
	const content = renderMemory(id, recorded, captureHash, metadata, accounts)
	try {
		writeAtomicFile(path, content, true)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
		const winner = existing()
		if (!winner) throw error
		return winner
	}
	return { id, title: metadata.title, path, recorded_at: recorded, replayed: false }
}
