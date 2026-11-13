import { spawn } from "node:child_process"
import { once } from "node:events"
import { resolve } from "node:path"
import type { Settings, SongyaSummary } from "../../../../apps/clara-ui/src/browser/index.js"
import type { Recollection } from "../chat/related-memories"
import { domainAPI } from "../../../server/test-domain-api"
import { settingsMutation } from "../core/settings-engine"
import { currentUserId } from "../core/users"
import { contextOwner } from "../chat/context-owner"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { callMCPResult } from "../integrations/mcp"
import { expandSettings } from "../core/workspace"

export interface SongyaPage {
	items: SongyaSummary[]
	total: number
	diagnostics?: { path: string; message: string }[]
}
export interface SongyaRecall {
	mode: string
	status: "ready" | "partial" | "unavailable"
	items: Recollection[]
	incomplete: boolean
	diagnostics?: { path: string; message: string }[]
}

/** Current native HTTP consumers; each test owns its disposable configuration. */
export async function songyaQuery<T>(
	settings: Settings,
	command: "list" | "read",
	input: { id?: string; owners?: string[]; text?: string; kind?: string; limit?: number; offset?: number },
) {
	await settingsMutation("save-device", { value: settings })
	if (command === "read") {
		const path = `/api/memory/memories/${encodeURIComponent(String(input.id))}`
		return { record: await domainAPI("GET", path, null) } as T
	}
	const params = new URLSearchParams()
	for (const key of ["kind", "limit", "offset"] as const)
		if (input[key] !== undefined) params.set(key, String(input[key]))
	if (input.text !== undefined) params.set("q", String(input.text))
	const owners = input.owners
	if (owners?.length === 1) params.set("user", owners[0])
	return domainAPI<T>("GET", `/api/memory/memories?${params}`, null)
}

export async function songyaRecall(settings: Settings, messages: string[]) {
	return contextOwner<SongyaRecall[]>({ op: "songya-recall", settings, messages })
}

export async function songyaWrite(settings: Settings, name: string, args: Record<string, unknown>, key?: string) {
	await settingsMutation("save-device", { value: settings })
	if (name === "save_memory")
		return domainAPI(
			"POST",
			"/api/memory/memories",
			args,
			currentUserId(),
			key ? { "Idempotency-Key": key } : undefined,
		)
	// Independent file tools exercise the current MCP client, not a memory API.
	const lease = await acquireMcpPool(expandSettings(settings).mcpServers ?? [])
	try {
		const handle = await lease.ensureConnected("songya", { wait: true })
		if (!handle) throw new Error("Controlled Songya is unavailable")
		const result = await callMCPResult(handle, name, args, undefined, undefined, key)
		if (result.isError) throw new Error(result.text)
		return result.structuredContent
	} finally {
		await lease.release()
	}
}

/** A real Songya HTTP process against the caller's disposable memory store. */
export async function startSongyaWeb(store: string) {
	const child = spawn(resolve(".bin/songya-web"), ["--store", store, "--listen", "127.0.0.1:0"], {
		stdio: ["ignore", "pipe", "pipe"],
	})
	let output = "",
		errors = ""
	child.stderr.on("data", (chunk) => {
		errors += chunk
	})
	const url = await new Promise<string>((done, reject) => {
		child.stdout.on("data", (chunk) => {
			output += chunk
			const match = /http:\/\/[^\s]+/.exec(output)
			if (match) done(match[0])
		})
		child.on("error", reject)
		child.on("exit", (code) => reject(new Error(`Songya exited ${code}: ${errors}`)))
	})
	return {
		url,
		async close() {
			if (child.exitCode === null) {
				child.kill("SIGTERM")
				await once(child, "exit")
			}
		},
	}
}
