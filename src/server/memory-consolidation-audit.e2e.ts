import { it, expect } from "vitest"
import { readFileSync } from "node:fs"
import type { Settings } from "@clara/shared"
import { auditMemoryConsolidation } from "$lib/server/memory/consolidation-audit"
import { memoryJudge } from "$lib/server/memory/consolidation-judge"
import { llmString } from "$lib/server/llm/strings"

it.skipIf(!process.env.CLARA_MEMORY_AUDIT_SOURCE)(
	"reports all historical memory proposals on a separate local snapshot",
	async () => {
		const settings = JSON.parse(readFileSync(process.env.CLARA_MEMORY_AUDIT_SETTINGS!, "utf8")) as Settings
		const prompt = settings.memoryStore?.consolidationPrompt?.trim()
			? settings.memoryStore.consolidationPrompt
			: llmString("memory.consolidation.judge")
		settings.llmBaseUrl = process.env.CLARA_MEMORY_JUDGE_URL!
		settings.memoryStore = { ...settings.memoryStore, consolidationPrompt: prompt }
		const judge = memoryJudge(settings)
		const report = await auditMemoryConsolidation({
			source: process.env.CLARA_MEMORY_AUDIT_SOURCE!,
			output: process.env.CLARA_MEMORY_AUDIT_OUTPUT!,
			model: settings.defaultModel,
			prompt,
			embedding: {
				baseUrl: process.env.CLARA_MEMORY_AUDIT_EMBEDDING_URL!,
				model: settings.memoryStore.mem0!.embeddingModel!,
				dimensions: settings.memoryStore.mem0!.embeddingDims,
				apiKey: settings.memoryStore.mem0!.embeddingApiKey ?? "local",
				batchSize: 1,
			},
			judge: async (existing, incoming, signal) => {
				for (;;) {
					const status = (await (await fetch(process.env.CLARA_MEMORY_AUDIT_ROUTER_STATUS!)).json()) as {
						models: { active_requests: number }[]
						gpu_admission: { phase: string; queued_inference: number; queued_media: number }
					}
					if (
						status.models.every((m) => m.active_requests === 0) &&
						status.gpu_admission.phase === "llm" &&
						status.gpu_admission.queued_inference === 0 &&
						status.gpu_admission.queued_media === 0
					)
						break
					await new Promise((resolve) => setTimeout(resolve, 1000))
					signal?.throwIfAborted()
				}
				return judge(
					existing,
					incoming,
					signal ? AbortSignal.any([signal, AbortSignal.timeout(90000)]) : AbortSignal.timeout(90000),
				)
			},
			progress: (r) => {
				if (r.processed % 10 === 0 || r.processed === r.records)
					console.log(
						JSON.stringify({
							processed: r.processed,
							total: r.records,
							comparisons: r.rows.length,
							proposals: r.rows.filter((x) => x.proposal && x.proposal.decision.action !== "KEEP_BOTH")
								.length,
							deferred: r.rows.filter((x) => x.error).length,
						}),
					)
			},
		})
		expect(report.processed).toBe(report.records)
		expect(report.sourceUnchanged).toBe(true)
	},
	7200000,
)
