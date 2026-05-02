#!/usr/bin/env node
import { copyFile, mkdir, readFile, rename, stat, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const root = join(homedir(), ".assistant")
const sharedDir = join(root, "shared")
const usersDir = join(root, "users")
const primary = sanitize(argValue("--primary") || process.env.ASSISTANT_DEFAULT_USER || "user-1")
const pairingCode = argValue("--pairing-code") || process.env.TELEGRAM_PAIRING_CODE || ""
const extraUsers = allArgValues("--user").map(sanitize).filter((id) => id && id !== primary)

await mkdir(sharedDir, { recursive: true })
await mkdir(usersDir, { recursive: true })
await ensureUser(primary)
for (const user of extraUsers) await ensureUser(user)

await writeJson(join(sharedDir, "users.json"), {
	users: [
		{ id: primary, label: label(primary) },
		...extraUsers.map((id) => ({ id, label: label(id) })),
	],
})

await copyIfExists(join(root, ".sessions.sqlite"), join(userDir(primary), ".sessions.sqlite"))
await copyIfExists(join(root, ".sessions.sqlite-wal"), join(userDir(primary), ".sessions.sqlite-wal"))
await copyIfExists(join(root, ".sessions.sqlite-shm"), join(userDir(primary), ".sessions.sqlite-shm"))
await copyIfExists(join(root, "research-notes.jsonl"), join(userDir(primary), "research-notes.jsonl"))
await copyIfExists(join(root, "openmemory.sqlite"), join(userDir(primary), "openmemory.sqlite"))
await copyIfExists(join(root, "openmemory.sqlite-wal"), join(userDir(primary), "openmemory.sqlite-wal"))
await copyIfExists(join(root, "openmemory.sqlite-shm"), join(userDir(primary), "openmemory.sqlite-shm"))
await copyDirMarkerless(join(root, "assets"), join(userDir(primary), "assets"))
await copyDirMarkerless(join(root, "identity"), join(userDir(primary), "identity"))

await migrateSettings()
await migrateTelegram()

console.log(`Migrated assistant data to ${userDir(primary)}`)
if (extraUsers.length) console.log(`Created empty profiles: ${extraUsers.join(", ")}`)

async function migrateSettings() {
	const legacyPath = join(root, "settings.json")
	if (!existsSync(legacyPath)) return
	const settings = JSON.parse(await readFile(legacyPath, "utf-8"))
	if (Array.isArray(settings.mcpServers)) {
		settings.mcpServers = settings.mcpServers.map((server) => {
			if (!server || typeof server !== "object" || String(server.name).toLowerCase() !== "openmemory") return server
			return {
				...server,
				env: {
					...(server.env ?? {}),
					OM_DB_PATH: "@/openmemory.sqlite",
					OPENMEMORY_URL: "http://127.0.0.1:8082",
				},
			}
		})
	}
	settings.workspace = `~/.assistant/users/${primary}`
	await writeJson(join(userDir(primary), "settings.json"), settings)
	for (const user of extraUsers) {
		const userSettings = JSON.parse(JSON.stringify(settings))
		userSettings.workspace = `~/.assistant/users/${user}`
		if (Array.isArray(userSettings.mcpServers)) {
			userSettings.mcpServers = userSettings.mcpServers.map((server) => {
				if (!server || typeof server !== "object" || String(server.name).toLowerCase() !== "openmemory") return server
				return {
					...server,
					env: {
						...(server.env ?? {}),
						OM_DB_PATH: "@/openmemory.sqlite",
						OPENMEMORY_URL: `http://127.0.0.1:${openMemoryPort(user)}`,
					},
				}
			})
		}
		await writeJson(join(userDir(user), "settings.json"), userSettings)
	}
	await backupLegacy(legacyPath)
}

async function migrateTelegram() {
	const legacyPath = join(root, "telegram.json")
	if (!existsSync(legacyPath)) return
	const legacy = JSON.parse(await readFile(legacyPath, "utf-8"))
	const telegramUserId = String(legacy.allowedUserId ?? "").trim()
	const chatId = String(legacy.chatId ?? telegramUserId).trim()
	const users = telegramUserId ? { [telegramUserId]: { userId: primary, chatId } } : {}
	await writeJson(join(sharedDir, "telegram.json"), {
		enabled: legacy.enabled === true,
		botToken: legacy.botToken,
		users,
		...(pairingCode ? { pairingCode } : {}),
		sessionName: legacy.sessionName ?? "Remote",
		autoRespond: legacy.autoRespond !== false,
		assistantBaseUrl: legacy.assistantBaseUrl ?? "http://127.0.0.1:3000",
	})
	await copyIfExists(join(root, "telegram-state.json"), join(sharedDir, "telegram-state.json"))
	await backupLegacy(legacyPath)
}

async function ensureUser(user) {
	await mkdir(userDir(user), { recursive: true })
	await mkdir(join(userDir(user), "assets"), { recursive: true })
	await mkdir(join(userDir(user), "identity"), { recursive: true })
}

function userDir(user) {
	return join(usersDir, user)
}

function sanitize(value) {
	return String(value).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "user"
}

function label(value) {
	return value.split(/[-_]/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(" ") || value
}

function openMemoryPort(user) {
	let hash = 0
	for (const ch of user) hash = (hash + ch.charCodeAt(0)) % 1000
	return 8100 + hash
}

function argValue(name) {
	const index = process.argv.indexOf(name)
	return index >= 0 ? process.argv[index + 1] : ""
}

function allArgValues(name) {
	const values = []
	for (let i = 0; i < process.argv.length; i++) {
		if (process.argv[i] === name && process.argv[i + 1]) values.push(process.argv[i + 1])
	}
	return values
}

async function copyIfExists(from, to) {
	if (!existsSync(from) || existsSync(to)) return
	await mkdir(dirname(to), { recursive: true })
	await copyFile(from, to)
}

async function copyDirMarkerless(from, to) {
	try {
		const info = await stat(from)
		if (!info.isDirectory() || existsSync(to)) return
		await mkdir(dirname(to), { recursive: true })
		await copyRecursive(from, to)
	} catch {}
}

async function copyRecursive(from, to) {
	const { cp } = await import("node:fs/promises")
	await cp(from, to, { recursive: true, force: false, errorOnExist: false })
}

async function writeJson(path, value) {
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

async function backupLegacy(path) {
	const backup = `${path}.legacy-global.bak`
	if (!existsSync(backup)) await rename(path, backup)
}
