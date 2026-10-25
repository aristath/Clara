import {
	constants,
	closeSync,
	existsSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { createHash } from "node:crypto"
import { MarkdownMemoryEngine, type EngineDocument, type EngineEmbedding } from "./markdown-engine"
import { memoryText } from "./records"
import { proposeConsolidation, type ConsolidationProposal } from "./consolidation"
import type { MemoryJudge } from "./consolidation-judge"

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex")
const inside = (parent: string, child: string) => {
	const r = relative(parent, child)
	return r === "" || (!r.startsWith(".." + sep) && r !== ".." && !r.startsWith(sep))
}
const escape = (text: string) =>
	text.replace(/[&<>"']/gu, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!)
export interface AuditRow {
	memory: EngineDocument
	closest?: EngineDocument
	rank?: number
	similarity?: number
	proposal?: ConsolidationProposal
	error?: string
	raw?: unknown
}
export interface AuditReport {
	createdAt: string
	updatedAt?: string
	finishedAt?: string
	source: string
	output: string
	sourceHashes: Record<string, string>
	sourceUnchanged?: boolean
	changedSourceFiles?: string[]
	addedSourceFiles?: string[]
	records: number
	processed: number
	rows: AuditRow[]
	prompt: string
	promptHash: string
	model: string
	reasoningEffort?: string
}
/** The source is opened only for reading. Even the Go engine's disposable indexes stay in the snapshot. */
export function snapshotMemories(source: string, output: string): { root: string; hashes: Record<string, string> } {
	source = realpathSync(source)
	output = join(realpathSync(dirname(resolve(output))), basename(output))
	if (inside(source, output) || inside(output, source))
		throw new Error("Audit output must be separate from the source collection")
	if (existsSync(output)) throw new Error("Choose a new audit output directory")
	mkdirSync(output, { mode: 0o700 })
	const root = join(output, "snapshot")
	mkdirSync(join(root, "records"), { recursive: true, mode: 0o700 })
	const hashes: Record<string, string> = {}
	for (const name of readdirSync(join(source, "records")).sort()) {
		if (!name.endsWith(".md")) continue
		const path = join(source, "records", name)
		if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
			throw new Error("Source records must be regular files")
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		let bytes: Buffer
		try {
			bytes = readFileSync(fd)
		} finally {
			closeSync(fd)
		}
		hashes[name] = hash(bytes)
		writeFileSync(join(root, "records", name), bytes, { mode: 0o600, flag: "wx" })
	}
	if (!Object.keys(hashes).length) throw new Error("No source memory files found")
	return { root, hashes }
}
function changedFiles(source: string, hashes: Record<string, string>): string[] {
	const names = readdirSync(join(source, "records")).filter((n) => n.endsWith(".md"))
	return [...new Set([...names, ...Object.keys(hashes)])].filter((name) => {
		try {
			return hash(readFileSync(join(source, "records", name))) !== hashes[name]
		} catch {
			return true
		}
	})
}
function textCell(doc: EngineDocument): string {
	const text = memoryText(doc.record)
	return `<div class="identity">${escape(doc.record.id)}</div><div class="memory">${escape(text)}</div>${doc.record.body !== text ? `<details><summary>Full stored text and original accounts</summary><pre>${escape(doc.record.body ?? "")}</pre></details>` : ""}`
}
export function renderMemoryAudit(report: AuditReport): string {
	const changed = report.rows.filter((r) => r.proposal && r.proposal.decision.action !== "KEEP_BOTH").length
	const failures = report.rows.filter((r) => r.error).length
	const elapsed = Math.max(
		0,
		Date.parse(report.finishedAt ?? report.updatedAt ?? report.createdAt) - Date.parse(report.createdAt),
	)
	const average = report.processed
		? `${(elapsed / report.processed / 1000).toFixed(2)} seconds`
		: "Waiting for the first completed memory"
	const timing = `<p id="memory-timing"><strong>Average time per memory: ${average}</strong><br><small>Elapsed time per completed memory, including startup, retrieval, model checks and waiting.</small></p>`
	const body = report.rows
		.map((row, index) => {
			const p = row.proposal,
				action = p?.decision.action ?? "DEFERRED"
			const reason = row.error ?? p?.decision.reason ?? "No comparison"
			const result = p?.record ? memoryText(p.record) : ""
			return `<tr class="${action.toLowerCase()}"><td><div class="identity">Check ${index + 1}</div>${textCell(row.memory)}</td><td>${row.closest ? `<div class="identity">Candidate ${row.rank ?? 1}${row.similarity === undefined ? "" : ` · similarity ${row.similarity.toFixed(3)}`}</div>${textCell(row.closest)}` : "No other candidate"}</td><td><strong>${action}</strong><p>${escape(reason)}</p>${p && p.requested.action !== action ? `<details><summary>Original model proposal: ${p.requested.action}</summary><pre>${escape(JSON.stringify({ requested: p.requested, coverage: p.coverage }, null, 2))}</pre></details>` : ""}${row.raw ? `<details><summary>Model response</summary><pre>${escape(JSON.stringify(row.raw, null, 2))}</pre></details>` : ""}</td><td>${result ? `<div class="memory">${escape(result)}</div><p class="identity">Original accounts and sources from both records would be retained.</p>` : "No replacement; both memories remain."}${p?.requested.action === "COMBINE" && !p.record ? `<details><summary>Combined text that was not accepted</summary><div class="memory">${escape(p.requested.memory ?? "")}</div></details>` : ""}</td></tr>`
		})
		.join("\n")
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Clara memory consolidation — local dry run</title><style>
body{font:15px/1.5 system-ui,sans-serif;margin:24px;color:#20252c;background:#fafafa}h1{font-size:25px}p{max-width:1100px}.notice{padding:14px;background:#eef4ff;border:1px solid #b9ccec;border-radius:6px}.table{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:1000px;background:white;table-layout:fixed}th,td{border:1px solid #cdd2d8;padding:14px;vertical-align:top;overflow-wrap:anywhere}th{position:sticky;top:0;background:#e9edf2;text-align:left}th:nth-child(1),th:nth-child(2){width:29%}th:nth-child(3){width:15%}th:nth-child(4){width:27%}.identity{font:12px/1.4 system-ui,sans-serif;color:#66717d;margin-bottom:8px}.memory,pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}details{margin-top:12px}summary{cursor:pointer;color:#415778}pre{font-size:13px}tr.combine td:nth-child(3),tr.keep_new td:nth-child(3),tr.keep_existing td:nth-child(3){background:#fff8e6}tr.deferred td:nth-child(3){background:#ffecec}small{color:#65717c}@media print{th{position:static}body{margin:0}details{display:block}}
</style></head><body><h1>Clara memory consolidation — local dry run</h1>${timing}<div class="notice"><strong>No changes are applied.</strong> Every row is an independent proposal against the same snapshot. Earlier proposals do not change later inputs. This is a review, not an executable deletion plan.</div><p><strong>${report.processed} / ${report.records} memories checked</strong> · ${report.rows.length} candidate comparisons · ${changed} consolidation proposals · ${failures} deferred comparisons.</p><p>Only the single closest other memory is compared. KEEP_BOTH ends the check without trying another candidate. Full standalone text is shown without truncation; expand the stored text to inspect original accounts. “KEEP_EXISTING” retains the candidate; “KEEP_NEW” retains the memory being checked; “COMBINE” proposes the text in the last column.</p><p>${report.finishedAt ? `Completed ${escape(report.finishedAt)}. Source memory contents ${report.sourceUnchanged ? "verified unchanged" : "changed during the audit; see report.json for the exact file list"}.` : `In progress since ${escape(report.createdAt)}.`}</p><details><summary>Audit configuration and judge prompt</summary><p>Model: ${escape(report.model)} · reasoning ${escape(report.reasoningEffort ?? "off")} · no tools or ambient conversation context.<br>Source: ${escape(report.source)}<br>Prompt SHA-256: ${report.promptHash}</p><pre>${escape(report.prompt)}</pre></details><div class="table"><table><thead><tr><th>Memory being checked — full text</th><th>Closest memory identified — full text</th><th>Decided action</th><th>Resulting memory / proposed new text</th></tr></thead><tbody>${body}</tbody></table></div></body></html>`
}
function save(report: AuditReport) {
	report.updatedAt = new Date().toISOString()
	writeFileSync(join(report.output, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 })
	writeFileSync(join(report.output, "report.html"), renderMemoryAudit(report), { mode: 0o600 })
}
export async function auditMemoryConsolidation(options: {
	source: string
	output: string
	embedding: EngineEmbedding
	judge: MemoryJudge
	prompt: string
	model: string
	signal?: AbortSignal
	progress?: (report: AuditReport) => void
}): Promise<AuditReport> {
	const { root, hashes } = snapshotMemories(options.source, options.output)
	const engine = new MarkdownMemoryEngine(root, options.embedding)
	const report: AuditReport = {
		createdAt: new Date().toISOString(),
		source: realpathSync(options.source),
		output: resolve(options.output),
		sourceHashes: hashes,
		records: 0,
		processed: 0,
		rows: [],
		prompt: options.prompt,
		promptHash: hash(options.prompt),
		model: options.model,
		reasoningEffort: "xhigh",
	}
	const hits: { items: { id: string }[]; total: number } = { items: [], total: 0 }
	do {
		const page = await engine.run("query", { limit: 50, offset: hits.items.length }, { signal: options.signal })
		if (page.diagnostics?.length) throw new Error("Snapshot has record diagnostics; refusing a partial audit")
		hits.total = page.total
		if (!page.items.length && hits.items.length < hits.total) throw new Error("Snapshot pagination stopped early")
		hits.items.push(...page.items)
	} while (hits.items.length < hits.total)
	if (hits.total !== Object.keys(hashes).length || new Set(hits.items.map((h) => h.id)).size !== hits.total)
		throw new Error("Snapshot inventory is incomplete; refusing a partial audit")
	const documents = (
		await engine.run("get-many", { ids: hits.items.map((h) => h.id) }, { signal: options.signal })
	).items.sort(
		(a, b) => a.record.created_at.localeCompare(b.record.created_at) || a.record.id.localeCompare(b.record.id),
	)
	report.records = documents.length
	save(report)
	const byId = new Map(documents.map((d) => [d.record.id, d]))
	for (const incoming of documents) {
		options.signal?.throwIfAborted()
		try {
			const candidates = await engine.run(
				"search",
				{ mode: "semantic", text: memoryText(incoming.record), limit: 2 },
				{ signal: options.signal },
			)
			if (candidates.mode !== "semantic" || candidates.degraded?.length)
				throw new Error("Semantic candidate retrieval is unavailable; no decision made")
			let rank = 0
			for (const candidate of candidates.items.filter((hit) => hit.id !== incoming.record.id).slice(0, 1)) {
				const old = byId.get(candidate.id)
				if (!old) throw new Error("Candidate is outside the snapshot")
				rank++
				try {
					const proposal = await proposeConsolidation(old, incoming, options.judge, options.signal)
					report.rows.push({ memory: incoming, closest: old, rank, similarity: candidate.score, proposal })
					if (proposal.decision.action !== "KEEP_BOTH") break
				} catch (error) {
					report.rows.push({
						memory: incoming,
						closest: old,
						rank,
						similarity: candidate.score,
						error: String(error),
						raw: error instanceof Error ? error.cause : undefined,
					})
					break
				}
			}
			if (!rank) report.rows.push({ memory: incoming, error: "No other memory is available for comparison" })
		} catch (error) {
			report.rows.push({ memory: incoming, error: String(error) })
		}
		report.processed++
		save(report)
		options.progress?.(report)
	}
	report.finishedAt = new Date().toISOString()
	report.addedSourceFiles = readdirSync(join(report.source, "records")).filter(
		(n) => n.endsWith(".md") && !Object.hasOwn(hashes, n),
	)
	report.changedSourceFiles = changedFiles(report.source, hashes).filter((n) => Object.hasOwn(hashes, n))
	report.sourceUnchanged = report.changedSourceFiles.length === 0
	const changedSnapshot = changedFiles(root, hashes)
	if (changedSnapshot.length) throw new Error("A snapshot memory changed unexpectedly; source was not modified")
	save(report)
	return report
}
