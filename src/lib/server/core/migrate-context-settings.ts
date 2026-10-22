import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs"
import { join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { deviceSettingsPath, parseDeviceSettings } from "./device-settings.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

type RecordValue = Record<string, unknown>
interface Document {
	path: string
	text: string
	value: RecordValue
}

function readDocument(path: string): Document | undefined {
	if (!existsSync(path)) {
		if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`Settings must be regular files: ${path}`)
		return undefined
	}
	assertRealDirectory(join(path, ".."))
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error(`Settings must be regular files: ${path}`)
	const text = readFileSync(path, "utf8")
	let value: unknown
	try {
		value = JSON.parse(text)
	} catch {
		throw new Error(`Settings must contain a JSON object: ${path}`)
	}
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`Settings must contain a JSON object: ${path}`)
	return { path, text, value: value as RecordValue }
}

function leaves(value: RecordValue, prefix = ""): [string, unknown][] {
	return Object.entries(value).flatMap(([key, item]) => {
		if (["__proto__", "constructor", "prototype"].includes(key) || key.includes("."))
			throw new Error("Invalid context settings field name")
		const path = `${prefix}${key}`
		return item && typeof item === "object" && !Array.isArray(item)
			? leaves(item as RecordValue, `${path}.`)
			: [[path, item] as [string, unknown]]
	})
}

function policy(document: Document): RecordValue {
	return Object.fromEntries(
		Object.entries(document.value).filter(([key]) => key === "contextSize" || key === "memoryContext"),
	)
}

/** Offline, explicit conversion only. No profile settings are consulted by the new runtime. */
export function migrateContextSettings(root: string, options: { apply?: boolean; sourceUser?: string } = {}) {
	if (options.sourceUser && !/^[a-z0-9_][a-z0-9_-]*$/.test(options.sourceUser))
		throw new Error("source-user must be a canonical user ID")
	const path = deviceSettingsPath(root)
	const shared = readDocument(path) ?? { path, text: "", value: {} }
	parseDeviceSettings(JSON.stringify(shared.value))
	const usersPath = join(root, "users")
	assertRealDirectory(usersPath)
	const profiles = existsSync(usersPath)
		? readdirSync(usersPath, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.sort((a, b) => a.name.localeCompare(b.name))
				.flatMap((entry) => {
					const document = readDocument(join(usersPath, entry.name, "settings.json"))
					return document ? [{ name: entry.name, document }] : []
				})
		: []
	if (options.sourceUser && !profiles.some((entry) => entry.name === options.sourceUser))
		throw new Error(`No settings file for source-user ${options.sourceUser}`)
	const candidates = new Map<string, { name: string; value: unknown }[]>()
	for (const { name, document } of [{ name: "shared", document: shared }, ...profiles]) {
		const settingsPolicy = policy(document)
		parseDeviceSettings(JSON.stringify(settingsPolicy))
		if (
			settingsPolicy.contextSize !== undefined &&
			(typeof settingsPolicy.contextSize !== "number" ||
				!Number.isSafeInteger(settingsPolicy.contextSize) ||
				settingsPolicy.contextSize < 0)
		)
			throw new Error(`Invalid contextSize in ${name}`)
		for (const [key, value] of leaves(policy(document))) {
			const list = candidates.get(key) ?? []
			list.push({ name, value })
			candidates.set(key, list)
		}
	}
	const selected: RecordValue = {}
	const resolved: { field: string; source: string }[] = []
	for (const [key, values] of candidates) {
		const different = values.some((item) => !isDeepStrictEqual(item.value, values[0].value))
		const chosen = options.sourceUser
			? (values.find((item) => item.name === options.sourceUser) ?? values.find((item) => item.name === "shared"))
			: undefined
		if (different && !chosen)
			throw new Error(
				`Conflicting ${key} in ${values.map((item) => item.name).join(", ")}; choose --source-user explicitly`,
			)
		const result = chosen ?? values[0]
		if (different) resolved.push({ field: key, source: result.name })
		const parts = key.split(".")
		let target = selected
		for (const part of parts.slice(0, -1)) target = (target[part] ??= {}) as RecordValue
		target[parts.at(-1)!] = result.value
	}
	const nextShared = { ...shared.value, ...selected }
	parseDeviceSettings(JSON.stringify(nextShared))
	const updates = profiles.flatMap(({ document }) => {
		if (!("contextSize" in document.value) && !("memoryContext" in document.value)) return []
		const next = { ...document.value }
		delete next.contextSize
		delete next.memoryContext
		return [{ document, next }]
	})
	if (!isDeepStrictEqual(nextShared, shared.value)) updates.unshift({ document: shared, next: nextShared })
	const report = {
		status: updates.length ? (options.apply ? "migrated" : "would-migrate") : "already-migrated",
		files: updates.map(({ document }) => relative(root, document.path)),
		resolved,
	}
	if (!options.apply || !updates.length) return report
	// Save every original before publishing anything. Existing backups are immutable.
	const backup = join(root, "shared", "context-settings-migration-backups")
	for (const document of [shared, ...updates.map((update) => update.document)]) {
		if (!document.text) continue
		const destination = join(backup, relative(root, document.path))
		if (!existsSync(destination)) writeAtomicFile(destination, document.text, true)
	}
	const previousBackup = readDocument(`${path}.bak`)
	if (previousBackup && !existsSync(join(backup, "shared", "settings.json.bak")))
		writeAtomicFile(join(backup, "shared", "settings.json.bak"), previousBackup.text, true)
	// Both canonical and recovery settings must contain the shared policy before profile cleanup.
	const text = `${JSON.stringify(nextShared, null, 2)}\n`
	writeAtomicFile(`${path}.bak`, text)
	writeAtomicFile(path, text)
	for (const { document, next } of updates) {
		if (document.path !== path) writeAtomicFile(document.path, `${JSON.stringify(next, null, 2)}\n`)
	}
	return report
}
