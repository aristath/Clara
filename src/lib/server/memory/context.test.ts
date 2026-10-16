import { describe, expect, it } from "vitest"
import { buildMemoryQuery, buildMemoryContext, formatMemoryContext } from "./context"
import type { Settings } from "$lib/types/settings"
import type { MemorySearchMatch } from "./store"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
}

function record(id: string, content: string, relevance: number | null): MemorySearchMatch {
	return {
		id,
		content,
		relevance,
		similarity: relevance,
		tags: null,
		metadata: null,
		created_at: null,
		updated_at: null,
		last_seen_at: null,
		salience: null,
		decay_lambda: null,
		version: null,
	}
}

describe("Memory chat context", () => {
	it("labels any memory categories without inventing a default", () => {
		const history = record("h", "Aristeidis recalls an event.", 0.9)
		history.metadata = { memory_type: "user-history" }
		const lesson = record("l", "Clara learned something useful.", 0.9)
		lesson.metadata = { memory_type: ["lesson", "household"] }
		const context = formatMemoryContext([history, lesson, record("u", "An unlabelled fact.", 0.9)])
		expect(context).toContain('memory_type=["user-history"]')
		expect(context).toContain('memory_type=["lesson","household"]')
		expect(context).toContain("An unlabelled fact.")
		expect(context).not.toContain("knowledge")
	})
	it("builds a query from recent user messages only", () => {
		const query = buildMemoryQuery([
			{ role: "assistant", content: "Coffee machines are often black." },
			{ role: "user", content: "I am redesigning my living room and comparing yellow curtains." },
			{ role: "assistant", content: "Let's compare fabric swatches." },
			{ role: "user", content: "Now help me choose a coffee maker for that room." },
		])

		expect(query).toContain("yellow curtains")
		expect(query).toContain("coffee maker")
		expect(query).not.toContain("Coffee machines are often black")
	})

	it("formats only high-relevance memory records", () => {
		const context = formatMemoryContext(
			[
				record("m1", "Ari dislikes yellow decor in the living room.", 0.72),
				record("m2", "Ari once mentioned rain.", 0.12),
				record("m3", "No relevance should not be injected.", null),
			],
			0.35,
		)

		expect(context).toContain("Relevant Memory")
		expect(context).toContain("yellow decor")
		expect(context).not.toContain("rain")
		expect(context).not.toContain("No relevance")
	})

	it("keeps relevant memory context semantic even when old time metadata exists", () => {
		const oldTimedMemory = record("m1", "Ari has an appointment tomorrow.", 0.9)
		oldTimedMemory.metadata = { memory_scope: "working", kind: "short_term" }
		const context = formatMemoryContext(
			[oldTimedMemory, record("m2", "Ari prefers concise implementation notes.", 0.8)],
			0.35,
		)

		expect(context).not.toContain("time-relevant")
		expect(context).toContain("appointment tomorrow")
		expect(context).toContain("concise implementation")
	})

	it("skips lookup when memory context is disabled", async () => {
		let calls = 0
		const context = await buildMemoryContext(
			{ ...settings, memoryContext: { enabled: false } },
			[{ role: "user", content: "This is long enough to search memories." }],
			{
				queryRecords: () => {
					calls++
					return Promise.resolve([])
				},
			},
		)

		expect(context).toBeNull()
		expect(calls).toBe(0)
	})

	it("allows memory context lookups up to ten seconds", async () => {
		let timeoutMs = 0
		await buildMemoryContext(
			{ ...settings, memoryContext: { timeoutMs: 10_000 } },
			[{ role: "user", content: "This is long enough to search memories." }],
			{
				queryRecords: (_query, opts) => {
					timeoutMs = opts.timeoutMs
					return Promise.resolve([])
				},
			},
		)

		expect(timeoutMs).toBe(10_000)
	})

	it("returns null when the lookup fails", async () => {
		const context = await buildMemoryContext(
			settings,
			[{ role: "user", content: "This is long enough to search memories." }],
			{
				queryRecords: () => {
					throw new Error("offline")
				},
			},
		)

		expect(context).toBeNull()
	})
})
