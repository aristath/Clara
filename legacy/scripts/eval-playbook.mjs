#!/usr/bin/env node
import runtime from "../data/runtime.json" with { type: "json" }
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const SERVICE_TOKEN_HEADER = "x-clara-service-token"
const baseUrl = process.argv[3] ?? runtime.server.internalMediaBaseUrl
const playbookId = process.argv[2]
const serviceAuthPath = join(homedir(), ".clara", "shared", "service-auth.json")

function serviceAuthToken() {
	try {
		const parsed = JSON.parse(readFileSync(serviceAuthPath, "utf8"))
		const token = typeof parsed.token === "string" ? parsed.token.trim() : ""
		if (token) return token
	} catch {
		/* unreadable or malformed token file — fall through to the error below */
	}
	throw new Error(`Missing service auth token at ${serviceAuthPath}`)
}

async function main() {
	if (!playbookId) {
		console.error("Usage: npm run eval:playbook -- <playbook-id> [base-url]")
		process.exit(2)
	}
	const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/playbooks/${encodeURIComponent(playbookId)}/validate`, {
		headers: { [SERVICE_TOKEN_HEADER]: serviceAuthToken() },
	})
	if (!res.ok) {
		console.error(await res.text())
		process.exit(1)
	}
	const result = await res.json()
	for (const warning of result.warnings ?? []) console.warn(`warning: ${warning}`)
	for (const error of result.errors ?? []) console.error(`error: ${error}`)
	if (!result.ok) process.exit(1)
	console.log(`playbook ${playbookId} validation ok`)
}

main().catch((err) => {
	console.error(err?.message ?? err)
	process.exit(1)
})
