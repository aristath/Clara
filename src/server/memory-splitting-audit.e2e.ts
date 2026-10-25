import { it, expect } from "vitest"
import { readFileSync } from "node:fs"
import type { Settings } from "@clara/shared"
import { auditMemorySplitting, memorySplitter } from "$lib/server/memory/splitting-audit"

it.skipIf(!process.env.CLARA_MEMORY_SPLIT_SOURCE)(
	"splits real memories on a local read-only snapshot, without consolidation",
	async () => {
		const settings = JSON.parse(readFileSync(process.env.CLARA_MEMORY_SPLIT_SETTINGS!, "utf8")) as Settings
		settings.llmBaseUrl = process.env.CLARA_MEMORY_JUDGE_URL!
		const prompt = readFileSync(process.env.CLARA_MEMORY_SPLIT_PROMPT!, "utf8")
		const split = memorySplitter(settings, prompt)
		const report = await auditMemorySplitting({
			source: process.env.CLARA_MEMORY_SPLIT_SOURCE!,
			resume: process.env.CLARA_MEMORY_SPLIT_RESUME === "1",
			output: process.env.CLARA_MEMORY_SPLIT_OUTPUT!,
			model: settings.defaultModel,
			prompt,
			beforeRequest: async () => {
				for (;;) {
					try {
						const response = await fetch(process.env.CLARA_MEMORY_SPLIT_ROUTER_STATUS!, {
							signal: AbortSignal.timeout(10000),
						})
						if (!response.ok) throw new Error("Inference status unavailable")
						const status = (await response.json()) as {
							models: { active_requests: number }[]
							gpu_admission: { phase: string; queued_inference: number; queued_media: number }
						}
						if (
							status.models.every((model) => model.active_requests === 0) &&
							status.gpu_admission.phase === "llm" &&
							!status.gpu_admission.queued_inference &&
							!status.gpu_admission.queued_media
						)
							return
					} catch {
						/* Wait for shared inference rather than making a competing request. */
					}
					await new Promise((resolve) => setTimeout(resolve, 1000))
				}
			},
			split: (memory, signal) =>
				split(
					memory,
					signal ? AbortSignal.any([signal, AbortSignal.timeout(600000)]) : AbortSignal.timeout(600000),
				),
			progress: (r) =>
				console.log(
					JSON.stringify({
						processed: r.processed,
						total: r.records,
						proposed: r.rows.reduce((n, row) => n + (row.parts?.length ?? 0), 0),
						failed: r.rows.filter((row) => row.error).length,
					}),
				),
		})
		expect(report.processed).toBe(report.records)
		expect(report.sourceUnchanged).toBe(true)
	},
	86400000,
)

it.skipIf(!process.env.CLARA_MEMORY_SPLIT_SMOKE)(
	"keeps Clara's first-person voice, names Aristeidis, and proposes native entity metadata",
	async () => {
		const settings = JSON.parse(readFileSync(process.env.CLARA_MEMORY_SPLIT_SETTINGS!, "utf8")) as Settings
		settings.llmBaseUrl = process.env.CLARA_MEMORY_JUDGE_URL!
		const split = memorySplitter(settings, readFileSync(process.env.CLARA_MEMORY_SPLIT_PROMPT!, "utf8"))
		const start = Date.now()
		const parts = await split(
			"Clara is the user's closest collaborator on his AI projects.",
			AbortSignal.timeout(600000),
		)
		const { writeFileSync } = await import("node:fs")
		writeFileSync(
			"/tmp/clara-split-metadata-smoke.json",
			JSON.stringify({ parts, milliseconds: Date.now() - start }, null, 2),
			{ mode: 0o600 },
		)
		expect(parts).toHaveLength(1)
		expect(parts[0].text).toMatch(/\bI\b/)
		expect(parts[0].text).toContain("Aristeidis")
		expect(parts[0].text).not.toMatch(/\bthe user\b|\bClara\b/)
		expect(parts[0].taxonomies.people).toContainEqual({ type: "text", text: "Clara" })
		expect(parts[0].taxonomies.people).toContainEqual({ type: "text", text: "Aristeidis" })
	},
	660000,
)
