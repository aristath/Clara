#!/usr/bin/env node
import { reactionCommand } from "../src/lib/server/soul/reactions.ts"

function parseFlags(args) {
	const flags = new Map()
	for (let index = 0; index < args.length; index++) {
		const key = args[index]
		if (!key.startsWith("--")) continue
		const value = args[index + 1]
		if (value === undefined || value.startsWith("--")) throw new Error(`${key} requires a value`)
		flags.set(key.slice(2), value)
		index++
	}
	return flags
}

function optionalInt(value) {
	if (value === undefined) return undefined
	const number = Number(value)
	return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : undefined
}

async function main(argv) {
	const [command, ...args] = argv
	const flags = parseFlags(args)
	const userId = flags.get("user")
	if (!userId || !/^[a-z0-9_][a-z0-9_-]*$/.test(userId)) throw new Error("Provide --user with the owning profile ID")
	if (command === "count")
		return JSON.stringify(
			await reactionCommand(userId, "count", { threshold: optionalInt(flags.get("threshold")) }),
		)
	if (command === "list")
		return JSON.stringify(
			await reactionCommand(userId, "list", { limit: optionalInt(flags.get("limit")) }),
			null,
			2,
		)
	if (command === "mark") {
		process.stdin.setEncoding("utf8")
		let input = ""
		if (!process.stdin.isTTY) for await (const chunk of process.stdin) input += chunk
		return JSON.stringify(await reactionCommand(userId, "mark", { rows: JSON.parse(input.trim()) }))
	}
	throw new Error("Usage: soul-reactions.mjs count|list|mark --user ID [--threshold N] [--limit N]")
}

try {
	console.log(await main(process.argv.slice(2)))
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err))
	process.exitCode = 1
}
