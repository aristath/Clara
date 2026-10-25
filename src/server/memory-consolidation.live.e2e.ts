import { describe, it, expect } from "vitest"
import { writeFileSync } from "node:fs"
import { memoryJudge } from "$lib/server/memory/consolidation-judge"
import { consolidationCases } from "./memory-consolidation-cases"

describe.skipIf(!process.env.CLARA_MEMORY_JUDGE_URL)(
	"memory judge with the configured model, no ambient context",
	() => {
		it("classifies synthetic pairs and checks combined text against both inputs", async () => {
			const judge = memoryJudge({
				llmBaseUrl: process.env.CLARA_MEMORY_JUDGE_URL!,
				llmApiKey: "local",
				defaultModel: process.env.CLARA_MEMORY_JUDGE_MODEL ?? "default",
				workspace: "/tmp",
				mcpServers: [],
			})
			const report = []
			for (const test of consolidationCases.filter(
				(c) =>
					!process.env.CLARA_MEMORY_JUDGE_CASES ||
					process.env.CLARA_MEMORY_JUDGE_CASES.split(",").includes(c.name),
			)) {
				const started = Date.now()
				try {
					const decision = await judge(test.existing, test.incoming, AbortSignal.timeout(60000))
					const coverage = []
					if (decision.action === "COMBINE")
						for (const source of [test.existing, test.incoming])
							coverage.push(await judge(decision.memory!, source, AbortSignal.timeout(60000)))
					report.push({
						name: test.name,
						expected: test.expected,
						decision,
						milliseconds: Date.now() - started,
						coverage,
						valid:
							decision.action === test.expected &&
							(decision.action !== "COMBINE" ||
								(coverage.every((d) => d.action === "KEEP_EXISTING") &&
									(test.contains ?? []).every((t) => decision.memory!.includes(t)))),
					})
				} catch (error) {
					report.push({
						name: test.name,
						expected: test.expected,
						error: String(error),
						raw: error instanceof Error ? error.cause : undefined,
						milliseconds: Date.now() - started,
						valid: false,
					})
				}
				if (process.env.CLARA_MEMORY_JUDGE_REPORT)
					writeFileSync(process.env.CLARA_MEMORY_JUDGE_REPORT, JSON.stringify(report, null, 2) + "\n")
			}
			expect(report.filter((r) => !r.valid)).toEqual([])
		}, 1200000)
	},
)
