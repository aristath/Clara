import { createHash } from "node:crypto"
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import type { MemoryTaxonomies } from "@clara/shared"
import { MarkdownMemoryEngine, type EngineDocument } from "./markdown-engine"
import { memoryText } from "./records"
import { snapshotMemories } from "./consolidation-audit"

export { memorySplitter, parseSplitMemories } from "./splitting"
import { parseSplitMemories, type SplitMemory, type MemorySplitter } from "./splitting"
export type { SplitMemory, MemorySplitter } from "./splitting"

export interface SplitAuditRow {
	original: EngineDocument
	parts?: SplitMemory[]
	error?: string
	raw?: unknown
	requestMilliseconds?: number
	waitMilliseconds?: number
}
export interface SplitAuditReport {
	createdAt: string
	updatedAt: string
	finishedAt?: string
	model: string
	reasoningEffort: "xhigh"
	prompt: string
	source: string
	output: string
	sourceHashes: Record<string, string>
	sourceUnchanged?: boolean
	changedSourceFiles?: string[]
	addedSourceFiles?: string[]
	records: number
	processed: number
	active?: string
	rows: SplitAuditRow[]
}
const escape = (text: string) =>
	text.replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
function renderMetadata(taxonomies: MemoryTaxonomies): string {
	const rows = Object.entries(taxonomies).map(
		([name, values]) =>
			`<div><b>${escape(name)}:</b> ${values.map((value) => escape(value.type === "text" ? value.text : JSON.stringify(value.type === "time" ? value.time : value))).join(" · ")}</div>`,
	)
	return `<div class="metadata">${rows.join("") || "No metadata proposed."}</div>`
}
export function renderSplittingAudit(report: SplitAuditReport): string {
	const elapsed = Math.max(0, Date.parse(report.finishedAt ?? report.updatedAt) - Date.parse(report.createdAt))
	const average = report.processed
		? `${(elapsed / report.processed / 1000).toFixed(2)} seconds`
		: "Waiting for the first completed memory"
	const count = report.rows.reduce((n, row) => n + (row.parts?.length ?? 0), 0)
	const failed = report.rows.filter((row) => row.error).length
	const body = report.rows
		.map((row, index) => {
			const record = row.original.record
			const text = memoryText(record)
			const active = report.active === record.id
			return `<tr${active ? ' class="active"' : ""}><td><small>${index + 1} · ${escape(record.id)}${record.title ? `<br>${escape(record.title)}` : ""}</small><div class="memory">${escape(text)}</div><details><summary>Existing metadata</summary>${renderMetadata(record.taxonomies ?? {})}</details>${record.body !== text ? `<details><summary>Full stored text and original accounts</summary><pre>${escape(record.body ?? "")}</pre></details>` : ""}</td><td>${row.parts ? `<ol>${row.parts.map((part) => `<li><div class="memory">${escape(part.text)}</div>${renderMetadata(part.taxonomies)}</li>`).join("")}</ol><small>${row.parts.length} proposed ${row.parts.length === 1 ? "memory" : "memories"} · model request ${((row.requestMilliseconds ?? 0) / 1000).toFixed(2)} s · waiting ${((row.waitMilliseconds ?? 0) / 1000).toFixed(2)} s</small>` : row.error ? `<strong>Failed — original retained</strong><p>${escape(row.error)}</p>${row.raw ? `<details><summary>Unaccepted model response</summary><pre>${escape(typeof row.raw === "string" ? row.raw : JSON.stringify(row.raw, null, 2))}</pre></details>` : ""}` : active ? "Splitting now…" : "Pending"}</td></tr>`
		})
		.join("\n")
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Clara real memories — splitting only</title><style>body{font:15px/1.5 system-ui,sans-serif;margin:24px;color:#20252c;background:#fafafa}h1{font-size:25px}.notice{padding:14px;background:#eef4ff;border:1px solid #b9ccec;border-radius:6px}table{border-collapse:collapse;width:100%;table-layout:fixed;background:white}th,td{border:1px solid #ccd2d8;padding:16px;vertical-align:top;overflow-wrap:anywhere}th{position:sticky;top:0;background:#e9edf2;text-align:left}th:first-child{width:44%}.memory,pre{white-space:pre-wrap;overflow-wrap:anywhere}pre{font:inherit}ol{margin:0;padding-left:24px}li{padding-bottom:14px;margin-bottom:14px;border-bottom:1px solid #e3e7ec}li:last-child{border:0}small{color:#66717d}.metadata{font-size:13px;color:#415778;background:#f4f6f9;padding:9px;margin-top:8px}details{margin-top:14px}summary{cursor:pointer;color:#415778}.active{background:#fff8e6}@media(max-width:700px){body{margin:8px}td,th{padding:10px}}@media print{th{position:static}}</style></head><body><h1>Clara real memories — splitting only</h1><p><strong>${report.processed} / ${report.records} originals checked</strong> · ${count} proposed memories · ${failed} failed requests</p><p><strong>Average elapsed time per checked memory: ${average}</strong><br><small>Includes startup, model requests and waiting for shared inference. The average uses completed checkpoints.</small></p><p class="notice">Local proposals for review. This run does not write to Clara’s memory files. No consolidation or deduplication is performed. Each original occupies one row, with all proposed sub-memories and their own metadata beside it.</p><p>${report.finishedAt ? `Completed ${escape(report.finishedAt)}. Original source memory contents ${report.sourceUnchanged ? "verified unchanged" : "changed during the run; see report.json for the file list"}.` : `Started ${escape(report.createdAt)}. Refresh to see completed results.`}</p><details><summary>Model and exact splitting prompt</summary><p>Model: ${escape(report.model)} · reasoning: xhigh · no tools or ambient conversation context.</p><pre>${escape(report.prompt)}</pre></details><table><thead><tr><th>Original memory — full text</th><th>All proposed standalone memories and metadata</th></tr></thead><tbody>${body}</tbody></table></body></html>`
}
function save(report: SplitAuditReport): void {
	report.updatedAt = new Date().toISOString()
	for (const [name, content] of [
		["report.json", JSON.stringify(report, null, 2) + "\n"],
		["report.html", renderSplittingAudit(report)],
	]) {
		const target = join(report.output, name)
		writeFileSync(target + ".tmp", content, { mode: 0o600 })
		renameSync(target + ".tmp", target)
	}
}
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
export async function auditMemorySplitting(options: {
	source: string
	output: string
	model: string
	prompt: string
	split: MemorySplitter
	beforeRequest?: (signal?: AbortSignal) => Promise<void>
	signal?: AbortSignal
	progress?: (report: SplitAuditReport) => void
	resume?: boolean
}): Promise<SplitAuditReport> {
	const root = join(resolve(options.output), "snapshot")
	let report: SplitAuditReport
	let hashes: Record<string, string>
	if (options.resume) {
		report = JSON.parse(readFileSync(join(options.output, "report.json"), "utf8")) as SplitAuditReport
		if (
			report.source !== resolve(options.source) ||
			report.output !== resolve(options.output) ||
			report.model !== options.model ||
			report.prompt !== options.prompt ||
			report.reasoningEffort !== "xhigh"
		)
			throw new Error("Resume requires the same source, output, model, reasoning and frozen prompt")
		hashes = report.sourceHashes
		if (report.rows.length !== report.records || Object.keys(hashes).length !== report.records)
			throw new Error("Cannot resume an incomplete snapshot inventory")
		for (const [name, expected] of Object.entries(hashes))
			if (hash(readFileSync(join(root, "records", name))) !== expected)
				throw new Error("Snapshot changed; refusing to resume")
		for (const row of report.rows) {
			// Recover lossless format corrections without paying for a new model request.
			if (!row.parts && typeof row.raw === "string") {
				try {
					row.parts = parseSplitMemories(row.raw)
				} catch {
					/* Retry only a genuinely unaccepted response. */
				}
			}
			if (row.parts) {
				delete row.error
				delete row.raw
			}
		}
		report.processed = report.rows.filter((row) => row.parts).length
		delete report.finishedAt
		delete report.active
	} else {
		const snapshot = snapshotMemories(options.source, options.output)
		hashes = snapshot.hashes
		const engine = new MarkdownMemoryEngine(root)
		const ids: string[] = []
		let total: number
		do {
			const page = await engine.run("query", { limit: 50, offset: ids.length }, { signal: options.signal })
			if (page.diagnostics?.length)
				throw new Error("Snapshot has record diagnostics; refusing a partial inventory")
			total = page.total
			if (!page.items.length && ids.length < total) throw new Error("Snapshot pagination stopped early")
			ids.push(...page.items.map((item) => item.id))
		} while (ids.length < total)
		if (total !== Object.keys(hashes).length || new Set(ids).size !== total)
			throw new Error("Snapshot inventory is incomplete")
		const originals = (await engine.run("get-many", { ids }, { signal: options.signal })).items.sort(
			(a, b) => a.record.created_at.localeCompare(b.record.created_at) || a.record.id.localeCompare(b.record.id),
		)
		if (originals.length !== total) throw new Error("Snapshot read-back is incomplete")
		const now = new Date().toISOString()
		report = {
			createdAt: now,
			updatedAt: now,
			source: resolve(options.source),
			output: resolve(options.output),
			sourceHashes: hashes,
			records: total,
			processed: 0,
			model: options.model,
			reasoningEffort: "xhigh",
			prompt: options.prompt,
			rows: originals.map((original) => ({ original })),
		}
	}

	save(report)
	for (const row of report.rows) {
		if (row.parts) continue
		delete row.error
		delete row.raw
		options.signal?.throwIfAborted()
		report.active = row.original.record.id
		save(report)
		const waiting = performance.now()
		try {
			await options.beforeRequest?.(options.signal)
			row.waitMilliseconds = performance.now() - waiting
			const started = performance.now()
			try {
				row.parts = await options.split(memoryText(row.original.record), options.signal)
			} finally {
				row.requestMilliseconds = performance.now() - started
			}
		} catch (error) {
			options.signal?.throwIfAborted()
			row.error = String(error)
			row.raw =
				error instanceof Error ? ("modelResponse" in error ? error.modelResponse : error.cause) : undefined
		}
		report.processed++
		delete report.active
		save(report)
		options.progress?.(report)
	}
	const unchanged = (path: string, name: string) => {
		try {
			return hash(readFileSync(join(path, "records", name))) === hashes[name]
		} catch {
			return false
		}
	}
	report.changedSourceFiles = Object.keys(hashes).filter((name) => !unchanged(report.source, name))
	report.addedSourceFiles = readdirSync(join(report.source, "records")).filter(
		(name) => name.endsWith(".md") && !Object.hasOwn(hashes, name),
	)
	report.sourceUnchanged = report.changedSourceFiles.length === 0
	if (Object.keys(hashes).some((name) => !unchanged(root, name)))
		throw new Error("A snapshot memory changed unexpectedly")
	report.finishedAt = new Date().toISOString()
	save(report)
	return report
}
