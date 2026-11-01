import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CLARA_DIR } from "./paths.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import type { DeviceSettings } from "@clara/shared"
import { isRecord } from "../records.ts"

type FieldType = "object" | "array" | "string" | "boolean" | "number" | "strings" | "stringRecord"
interface FieldTypes {
	[field: string]: FieldType | FieldTypes
}

const autonomyFields: FieldTypes = { enabled: "boolean", intervalMs: "number", minIdleMs: "number" }
const permissionProfileFields: FieldTypes = { default: "string", tools: "stringRecord", shortcodes: "stringRecord" }

// Check supplied fields, without requiring defaults or changing legacy/unknown values.
const fieldTypes = {
	subconsciousEnabled: "boolean",
	contextSize: "number",
	memoryContext: {
		enabled: "boolean",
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
	audioInputDevices: "strings",
	audioOutputDevices: "strings",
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
	soulUpdate: { enabled: "boolean" },
	memoryStore: {
		revisionPrompt: "string",
		reviewPrompt: "string",
		userId: "string",
		collectionName: "string",
		embeddingModel: "string",
		embeddingBaseUrl: "string",
		embeddingApiKey: "string",
		embeddingDims: "number",
		duplicateThreshold: "number",
	},
} satisfies Record<Exclude<keyof DeviceSettings, "activityHeartbeatMs">, FieldType | FieldTypes>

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

export function readDeviceSettingsRecord(): Record<string, unknown> {
	try {
		return readDeviceSettingsFile(deviceSettingsPath())
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
		throw error
	}
}

/** Publish the complete configuration in one atomic replacement. */
export function writeDeviceSettingsRecord(value: object): void {
	const text = `${JSON.stringify(value, null, 2)}\n`
	parseDeviceSettings(text)
	let published = false
	try {
		writeAtomicFile(deviceSettingsPath(), text, false, () => {
			published = true
		})
	} catch (error) {
		if (published) throw new DeviceSettingsPublishedError(error)
		throw error
	}
}
