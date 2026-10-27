import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CLARA_DIR } from "./paths.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import type { DeviceSettings } from "@clara/shared"

type FieldType = "object" | "array" | "string" | "boolean" | "number" | "strings" | "stringRecord"
interface FieldTypes {
	[field: string]: FieldType | FieldTypes
}

const autonomyFields: FieldTypes = { enabled: "boolean", intervalMs: "number", minIdleMs: "number" }
const permissionProfileFields: FieldTypes = { default: "string", tools: "stringRecord", shortcodes: "stringRecord" }

// Check supplied fields, without requiring defaults or changing legacy/unknown values.
const fieldTypes = {
	contextSize: "number",
	memoryContext: {
		enabled: "boolean",
		limit: "number",
		minScore: "number",
		maxChars: "number",
		user: { limit: "number", minScore: "number" },
		assistant: { limit: "number", minScore: "number" },
		timeoutMs: "number",
	},
	presenceContextMessages: "number",
	chatCompaction: { recentMessages: "number", model: "string", prompt: "string" },
	wakeWord: {
		enabled: "boolean",
		phrase: "string",
		sessionId: "string",
		threshold: "number",
		userId: "string",
		mode: "string",
	},
	audioInputDevice: "string",
	audioOutputDevice: "string",
	audioAutoPlay: "boolean",
	speechVolume: "number",
	breathingVolume: "number",
	llmBaseUrl: "string",
	llmApiKey: "string",
	defaultModel: "string",
	innerVoiceModel: "string",
	reasoningLevels: "strings",
	defaultReasoningEffort: "string",
	urlSummarizerBaseUrl: "string",
	browserSearchBaseUrl: "string",
	// activityHeartbeatMs deliberately accepts legacy values through its existing normalizer.
	mcpServers: "array",
	toolPermissions: {
		profiles: {
			chat: permissionProfileFields,
			playbooks: permissionProfileFields,
			inner_thought: permissionProfileFields,
			inner_autonomy: permissionProfileFields,
		},
	},
	toolIntentGuard: {
		enabled: "boolean",
		preTurnPhrases: "strings",
		postTurnPhrases: "strings",
		preTurnNotice: "string",
		postTurnNotice: "string",
	},
	autonomy: { generic: autonomyFields, user: autonomyFields },
	postRunHook: { playbookId: "string" },
	soulUpdate: { enabled: "boolean" },
	memoryStore: {
		revisionPrompt: "string",
		reviewPrompt: "string",
		backend: "string",
		mem0: {
			userId: "string",
			collectionName: "string",
			vectorStoreProvider: "string",
			vectorStoreConfig: "object",
			embedderProvider: "string",
			embeddingModel: "string",
			embeddingBaseUrl: "string",
			embeddingApiKey: "string",
			embeddingDims: "number",
			llmProvider: "string",
			llmModel: "string",
			llmBaseUrl: "string",
			llmApiKey: "string",
			disableHistory: "boolean",
			infer: "boolean",
			duplicateThreshold: "number",
		},
	},
} satisfies Record<Exclude<keyof DeviceSettings, "activityHeartbeatMs">, FieldType | FieldTypes>

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value)
}

function validField(value: unknown, type: FieldType): boolean {
	if (type === "array") return Array.isArray(value)
	if (type === "object") return isRecord(value)
	if (type === "number") return typeof value === "number" && Number.isFinite(value)
	if (type === "strings") return Array.isArray(value) && value.every((item) => typeof item === "string")
	if (type === "stringRecord")
		return isRecord(value) && Object.values(value).every((item) => typeof item === "string")
	return typeof value === type
}

function checkFields(value: Record<string, unknown>, fields: FieldTypes, prefix = ""): void {
	for (const [field, type] of Object.entries(fields)) {
		if (!(field in value)) continue
		const path = `${prefix}${field}`
		const input = value[field]
		if (typeof type === "object") {
			if (!isRecord(input)) throw new Error(`Invalid device settings field: ${path}`)
			checkFields(input, type, `${path}.`)
		} else if (!validField(input, type)) throw new Error(`Invalid device settings field: ${path}`)
	}
}

export function deviceSettingsPath(root = CLARA_DIR): string {
	return join(root, "shared", "settings.json")
}

export function parseDeviceSettings(text: string): Record<string, unknown> {
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		// JSON parse errors can include credentials from the input. Never log them.
		throw new Error("Device settings must contain a JSON object")
	}
	if (!isRecord(value)) throw new Error("Device settings must contain a JSON object")
	checkFields(value, fieldTypes)
	if (Array.isArray(value.mcpServers)) {
		for (const server of value.mcpServers as unknown[]) {
			if (!isRecord(server) || typeof server.name !== "string")
				throw new Error("Invalid device settings field: mcpServers.name")
			checkFields(
				server,
				{
					title: "string",
					group: "string",
					description: "string",
					transport: "string",
					command: "string",
					url: "string",
					args: "strings",
					env: "stringRecord",
					headers: "stringRecord",
				},
				"mcpServers.",
			)
		}
	}
	return value
}

/** The new settings are visible, but their save did not complete. */
export class DeviceSettingsPublishedError extends Error {
	constructor(cause: unknown) {
		super("Settings were applied, but saving did not finish. Please retry saving.", { cause })
	}
}

export function readDeviceSettingsFile(path: string): Record<string, unknown> {
	assertRealDirectory(dirname(path))
	const stat = lstatSync(path)
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Device settings must be a regular file")
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Device settings must be a regular file")
		return parseDeviceSettings(readFileSync(fd, "utf8"))
	} finally {
		closeSync(fd)
	}
}

const lastGood = new Map<string, Record<string, unknown>>()
const warned = new Set<string>()

function recovered(path: string, value: Record<string, unknown>, source: string): Record<string, unknown> {
	if (!warned.has(path)) {
		console.warn(
			`Device settings unavailable at ${path}; using ${source}. Restore the file or save settings to repair it.`,
		)
		warned.add(path)
	}
	return structuredClone(value)
}

/** Reads retry the canonical file each time; recovery never overwrites damaged files. */
export function readDeviceSettingsRecord(): Record<string, unknown> {
	const path = deviceSettingsPath()
	try {
		const value = readDeviceSettingsFile(path)
		lastGood.set(path, value)
		warned.delete(path)
		return structuredClone(value)
	} catch (primaryError) {
		const cached = lastGood.get(path)
		if (cached) return recovered(path, cached, "the last valid settings loaded by this process")
		try {
			const value = readDeviceSettingsFile(`${path}.bak`)
			lastGood.set(path, value)
			return recovered(path, value, "the last-good backup")
		} catch (backupError) {
			if (missing(primaryError) && missing(backupError)) return {} // A new installation.
			throw new Error(`No readable device settings at ${path}; restore settings.json or settings.json.bak`, {
				cause: backupError,
			})
		}
	}
}

/** Keep a durable previous configuration before atomically publishing the new one. */
export function writeDeviceSettingsRecord(value: object): void {
	const path = deviceSettingsPath()
	const text = `${JSON.stringify(value, null, 2)}\n`
	const next = parseDeviceSettings(text)
	const previous = readDeviceSettingsRecord()
	const initial = !lastGood.has(path)
	const backup = initial ? next : previous
	let published = false
	const onPublished = () => {
		published = true
		lastGood.set(path, next)
		warned.delete(path)
	}
	try {
		// The first backup is immediately readable through recovery, even without a primary.
		writeAtomicFile(`${path}.bak`, `${JSON.stringify(backup, null, 2)}\n`, false, initial ? onPublished : undefined)
		writeAtomicFile(path, text, false, onPublished)
	} catch (error) {
		if (published) throw new DeviceSettingsPublishedError(error)
		throw error
	}
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT"
}
