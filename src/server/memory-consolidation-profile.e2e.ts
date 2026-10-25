import { it, expect } from "vitest"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Settings } from "@clara/shared"
import type { AuditReport, AuditRow } from "$lib/server/memory/consolidation-audit"
import { MarkdownMemoryEngine } from "$lib/server/memory/markdown-engine"
import { memoryJudge } from "$lib/server/memory/consolidation-judge"
import { proposeConsolidation } from "$lib/server/memory/consolidation"
import { memoryText } from "$lib/server/memory/records"

it.skipIf(!process.env.CLARA_MEMORY_PROFILE_REPORT)(
	"measures search, inference and idle waits on a few real audit pairs",
	async () => {
		const path = process.env.CLARA_MEMORY_PROFILE_REPORT!
		const report = JSON.parse(readFileSync(path, "utf8")) as AuditReport
		const settings = JSON.parse(readFileSync(process.env.CLARA_MEMORY_AUDIT_SETTINGS!, "utf8")) as Settings
		settings.llmBaseUrl = process.env.CLARA_MEMORY_JUDGE_URL!
		settings.memoryStore = { ...settings.memoryStore, consolidationPrompt: report.prompt }
		const judge = memoryJudge(settings)
		const embedding = settings.memoryStore.mem0!
		const engine = new MarkdownMemoryEngine(join(report.output, "snapshot"), {
			baseUrl: process.env.CLARA_MEMORY_AUDIT_EMBEDDING_URL!,
			model: embedding.embeddingModel!,
			dimensions: embedding.embeddingDims,
			apiKey: embedding.embeddingApiKey ?? "local",
			batchSize: 1,
		})
		const rows = report.rows
			.filter((r): r is AuditRow & { closest: NonNullable<AuditRow["closest"]> } => !!r.closest)
			.sort(
				(a, b) =>
					memoryText(a.memory.record).length +
					memoryText(a.closest.record).length -
					(memoryText(b.memory.record).length + memoryText(b.closest.record).length),
			)
		const samples = [rows[0], rows[Math.floor(rows.length / 2)], rows.at(-1)!]
		const results = []
		for (const row of samples) {
			const searchStart = performance.now()
			await engine.run("search", { mode: "semantic", text: memoryText(row.memory.record), limit: 6 })
			const searchMs = performance.now() - searchStart
			let waitMs = 0,
				modelMs = 0,
				requests = 0
			const result = await proposeConsolidation(row.closest, row.memory, async (existing, incoming) => {
				const waiting = performance.now()
				for (;;) {
					const status = (await (await fetch(process.env.CLARA_MEMORY_AUDIT_ROUTER_STATUS!)).json()) as {
						models: { active_requests: number }[]
						gpu_admission: { phase: string; queued_inference: number; queued_media: number }
					}
					if (
						status.models.every((m) => m.active_requests === 0) &&
						status.gpu_admission.phase === "llm" &&
						!status.gpu_admission.queued_inference &&
						!status.gpu_admission.queued_media
					)
						break
					await new Promise((resolve) => setTimeout(resolve, 1000))
				}
				waitMs += performance.now() - waiting
				const started = performance.now()
				requests++
				try {
					return await judge(existing, incoming, AbortSignal.timeout(90000))
				} finally {
					modelMs += performance.now() - started
				}
			})
			results.push({
				memoryId: row.memory.record.id,
				candidateId: row.closest.record.id,
				inputCharacters: memoryText(row.memory.record).length + memoryText(row.closest.record).length,
				searchMs: Math.round(searchMs),
				waitMs: Math.round(waitMs),
				modelMs: Math.round(modelMs),
				modelRequests: requests,
				action: result.decision.action,
			})
			writeFileSync(join(report.output, "timing-sample.json"), JSON.stringify(results, null, 2) + "\n", {
				mode: 0o600,
			})
		}
		console.log(JSON.stringify(results))
		expect(results).toHaveLength(3)
	},
	900000,
)
