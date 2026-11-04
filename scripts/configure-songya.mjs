#!/usr/bin/env node
// Run on the Clara host, after building the repository at its final path.
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { CLARA_DIR } from "../src/lib/server/core/paths.ts"
import { readDeviceSettingsRecord, writeDeviceSettingsRecord } from "../src/lib/server/core/device-settings.ts"

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const settings = readDeviceSettingsRecord()
const servers = (settings.mcpServers ??= [])
const existing = servers.find((server) => server.name === "songya")
const storeIndex = existing?.args?.indexOf("--store") ?? -1
const store = resolve(
	process.argv[2] ?? (storeIndex >= 0 ? existing.args[storeIndex + 1] : undefined) ?? join(CLARA_DIR, "memory"),
)
const server = {
	...existing,
	name: "songya",
	transport: "stdio",
	command: join(root, ".bin/songya-mcp"),
	args: ["--store", store],
}
if (existing) Object.assign(existing, server)
else servers.push(server)
writeDeviceSettingsRecord(settings)
console.log(`sōngyā MCP registered with store ${store}. Restart Clara to load it.`)
