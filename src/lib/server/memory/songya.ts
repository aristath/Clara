import { execFile } from "node:child_process"
import { join } from "node:path"
import { type Settings } from "@clara/shared"
import { appRoot } from "../core/app-root"
import { expandSettings } from "../core/workspace"
import { currentUserId } from "../core/users"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { callMCPResult } from "../integrations/mcp"
import type { Recollection } from "../chat/related-memories"

import type { SongyaSummary } from "@clara/shared"
export type { SongyaRecord } from "@clara/shared"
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

export function songyaLocation(settings: Settings) {
	const server = expandSettings(settings).mcpServers?.find((s) => s.name === "songya")
	if (!server) throw new Error("Songya is not registered; run npm run songya:configure")
	const option = (name: string) => {
		const value = server.args?.find((arg) => arg.startsWith(`${name}=`))
		if (value) return value.slice(name.length + 1)
		const index = server.args?.indexOf(name) ?? -1
		return index >= 0 ? server.args?.[index + 1] : undefined
	}
	const store = option("--store")
	if (!store) throw new Error("Songya registration needs --store")
	return { store, config: option("--config") }
}

/** Native query bridge. A batch scans the catalogue once for all messages. */
export function songyaQuery<T>(
	settings: Settings,
	command: "list" | "read" | "stats" | "configuration",
	input: Record<string, unknown> = {},
	signal?: AbortSignal,
): Promise<T> {
	const location = songyaLocation(settings)
	return new Promise((resolve, reject) => {
		const child = execFile(
			join(appRoot(), ".bin", "songya-query"),
			[],
			{
				signal,
				timeout: 60000,
				maxBuffer: 64 * 1024 * 1024,
			},
			(error, stdout, stderr) => {
				if (error) return reject(new Error(`Songya ${command} unavailable: ${stderr.trim() || error.message}`))
				try {
					resolve(JSON.parse(stdout) as T)
				} catch (error) {
					reject(error instanceof Error ? error : new Error(String(error)))
				}
			},
		)
		child.stdin?.on("error", () => {
			/* exit/error above owns this failure. */
		}) // exit/error above owns the result, including EPIPE.
		child.stdin?.end(JSON.stringify({ ...location, command, ...input }))
	})
}

/** Thin HTTP client: Songya owns all ranking, limits, thresholds and traversal. */
export async function songyaRecall(
	settings: Settings,
	messages: string[],
	signal?: AbortSignal,
): Promise<SongyaRecall[]> {
	const configured = settings.songyaBaseUrl?.trim()
	const base = (configured?.length ? configured : "http://127.0.0.1:8664").replace(/\/$/, "")
	const response = await fetch(base + "/api/recall", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ messages, owners: songyaOwners() }),
		signal: AbortSignal.any([AbortSignal.timeout(65000), ...(signal ? [signal] : [])]),
	})
	const value = (await response.json()) as { error?: string; results?: SongyaRecall[] }
	if (!response.ok) throw new Error(value.error ?? `Songya recall returned HTTP ${response.status}`)
	if (
		!Array.isArray(value.results) ||
		value.results.length !== messages.length ||
		value.results.some(
			(r: SongyaRecall) =>
				r.mode !== "semantic" ||
				!["ready", "partial", "unavailable"].includes(r.status) ||
				typeof r.incomplete !== "boolean" ||
				!Array.isArray(r.items) ||
				r.items.some((item) => typeof item.id !== "string" || typeof item.content !== "string"),
		)
	)
		throw new Error("Songya returned an incomplete recall response")
	return value.results.map((r: SongyaRecall) => ({
		...r,
		items: r.items.map((item) => ({ ...item, score: item.score ?? null })),
	}))
}

export function songyaOwners(): string[] {
	return [...new Set([currentUserId(), "clara"])]
}

/** UI writes use the same MCP tools and ownership/retry path as the agent. */
export async function songyaWrite(
	settings: Settings,
	name: string,
	args: Record<string, unknown>,
	invocationId?: string,
) {
	const lease = await acquireMcpPool(expandSettings(settings).mcpServers ?? [])
	try {
		await lease.ensureConnected("songya", { wait: true })
		const handle = lease.handles().find((s) => s.name === "songya")
		if (!handle) throw new Error("Songya is unavailable; your memory was not saved")
		const result = await callMCPResult(handle, name, args, undefined, undefined, invocationId)
		if (result.isError) throw new Error(JSON.stringify(result.structuredContent ?? result.text))
		return result.structuredContent
	} finally {
		await lease.release()
	}
}

/** Direct MCP writes have durable receipts keyed by the original invocation. */
export const songyaWriteToolNames = new Set([
	"mcp__songya__save_memory",
	"mcp__songya__save_entity",
	"mcp__songya__save_topic",
	"mcp__songya__save_story",
])
