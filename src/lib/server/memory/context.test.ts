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
		const context = formatMemoryContext([
			record("m1", "John dislikes yellow decor in the living room.", 0.72),
			record("m2", "John once mentioned rain.", 0.12),
			record("m3", "No relevance should not be injected.", null),
		], 0.35)

		expect(context).toContain("Relevant Memory")
		expect(context).toContain("yellow decor")
		expect(context).not.toContain("rain")
		expect(context).not.toContain("No relevance")
	})

	it("includes time-relevant memories in relevant memory context", () => {
		const working = record("m1", "John has an appointment tomorrow.", 0.9)
		working.metadata = { memory_scope: "working", kind: "short_term", event_at_local: "2026-05-14 09:30:00" }
		const context = formatMemoryContext([
			working,
			record("m2", "John prefers concise implementation notes.", 0.8),
		], 0.35)

		expect(context).toContain("[time-relevant memory; event=2026-05-14 09:30:00]")
		expect(context).toContain("appointment tomorrow")
		expect(context).toContain("concise implementation")
	})

	it("skips lookup when memory context is disabled", async () => {
		let calls = 0
		const context = await buildMemoryContext(
			{ ...settings, memoryContext: { enabled: false } },
			[{ role: "user", content: "This is long enough to search memories." }],
			{ queryRecords: async () => { calls++; return [] } },
		)

		expect(context).toBeNull()
		expect(calls).toBe(0)
	})

	it("allows memory context lookups up to ten seconds", async () => {
		let timeoutMs = 0
		await buildMemoryContext(
			{ ...settings, memoryContext: { timeoutMs: 10_000 } },
			[{ role: "user", content: "This is long enough to search memories." }],
			{ queryRecords: async (_query, opts) => { timeoutMs = opts.timeoutMs; return [] } },
		)

		expect(timeoutMs).toBe(10_000)
	})

	it("returns null when the lookup fails", async () => {
		const context = await buildMemoryContext(
			settings,
			[{ role: "user", content: "This is long enough to search memories." }],
			{ queryRecords: async () => { throw new Error("offline") } },
		)

		expect(context).toBeNull()
	})
})
