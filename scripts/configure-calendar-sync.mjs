#!/usr/bin/env node
// Run on the Clara host, after installing the repository at its final path.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { writeAtomicFile } from "../src/lib/server/files/atomic.ts"

const python = process.argv[2]
if (!python || !python.startsWith("/"))
	throw new Error("Usage: node scripts/configure-calendar-sync.mjs /absolute/path/to/eds-mcp/.venv/bin/python")
const root = dirname(dirname(fileURLToPath(import.meta.url)))
const { sync } = JSON.parse(readFileSync(join(root, "data/calendar.json"), "utf8"))
const settingsPath = join(homedir(), ".clara/shared/settings.json")
const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
const server = settings.mcpServers.find((server) => server.name === sync.server)
if (!server || server.transport !== "stdio") throw new Error("Selected Evolution MCP server must use stdio")
const script = resolve(root, "scripts/evolution-calendar-mcp.py")
if (basename(server.command) === "flatpak-spawn") {
	const args = server.args ?? []
	const executable = args.findIndex((arg) => !arg.startsWith("--"))
	if (executable < 0) throw new Error("Cannot locate the Evolution executable in flatpak-spawn arguments")
	server.args = [...args.slice(0, executable), python, script]
} else {
	server.command = python
	server.args = [script]
}
writeAtomicFile(settingsPath, JSON.stringify(settings, null, 2) + "\n")
console.log(`Calendar sync tools configured for ${sync.server}. Restart Clara to load them.`)
