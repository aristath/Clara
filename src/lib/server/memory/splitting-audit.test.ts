import { expect, it, vi } from "vitest"
import { createServer } from "node:http"
import { createHash } from "node:crypto"
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord } from "./records"
import { auditMemorySplitting, memorySplitter, parseSplitMemories, type SplitMemory } from "./splitting-audit"
function files(root: string): Record<string, string> {
	const result: Record<string, string> = {}
	for (const name of readdirSync(root)) {
		const path = join(root, name)
		if (lstatSync(path).isDirectory())
			for (const [key, value] of Object.entries(files(path))) result[name + "/" + key] = value
		else result[name] = createHash("sha256").update(readFileSync(path)).digest("hex")
	}
	return result
}
it("groups all parts beside each original, retains failed originals, and never changes source files or indexes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "clara-split-audit-")),
		source = join(dir, "source"),
		output = join(dir, "audit")
	try {
		const engine = new MarkdownMemoryEngine(source)
		await createMemoryRecord(
			engine,
			{ body: 'One <script>alert("x")</script> account.' },
			{ original_account: "Original testimony stays accessible." },
		)
		await createMemoryRecord(engine, { body: "A second original must survive a failed split." })
		const before = files(source)
		const split = vi.fn((memory: string) => {
			if (memory.startsWith("A second")) return Promise.reject(new Error("Invalid model response"))
			return Promise.resolve<SplitMemory[]>([
				{
					text: "First separately useful part.",
					taxonomies: { people: [{ type: "text" as const, text: "Clara" }] },
				},
				{
					text: "Second separately useful part.",
					taxonomies: {
						people: [{ type: "text" as const, text: "Aristeidis" }],
						event_time: [{ type: "time" as const, time: { date: "2011", approximate: true } }],
					},
				},
			])
		})
		const report = await auditMemorySplitting({
			source,
			output,
			model: "test",
			prompt: "Split prompt",
			split,
			beforeRequest: () => {
				const html = readFileSync(join(output, "report.html"), "utf8")
				expect(html.match(/<tr(?: class="active")?>/g)).toHaveLength(3)
				return Promise.resolve()
			},
		})
		expect(files(source)).toEqual(before)
		expect(files(join(output, "snapshot", "records"))).toEqual(files(join(source, "records")))
		expect(report.sourceUnchanged).toBe(true)
		expect(report.records).toBe(2)
		expect(report.processed).toBe(2)
		expect(report.rows).toHaveLength(2)
		expect(report.rows.filter((row) => row.error)).toHaveLength(1)
		expect(report.rows.find((row) => row.parts)?.parts).toHaveLength(2)
		expect(split).toHaveBeenCalledTimes(2)
		expect(split.mock.calls.map(([memory]) => memory).join(" ")).not.toContain("Original testimony")
		const html = readFileSync(join(output, "report.html"), "utf8")
		expect(html.match(/<table>/g)).toHaveLength(1)
		expect(html.match(/<th>/g)).toHaveLength(2)
		expect(html.match(/<tr(?: class="active")?>/g)).toHaveLength(3)
		expect(html).toContain("First separately useful part.")
		expect(html).toContain("Second separately useful part.")
		expect(html).toContain("<b>people:</b>")
		expect(html).toContain("Clara")
		expect(html).toContain("Aristeidis")
		const parts = report.rows.find((row) => row.parts)!.parts!
		expect(parts[0].taxonomies.people).toEqual([{ type: "text", text: "Clara" }])
		expect(parts[0].taxonomies.event_time).toBeUndefined()
		expect(parts[1].taxonomies.event_time).toEqual([{ type: "time", time: { date: "2011", approximate: true } }])
		// The existing native engine accepts the proposed metadata without a translation schema.
		const provisional = new MarkdownMemoryEngine(join(dir, "provisional"))
		for (const part of parts) await provisional.run("create", { body: part.text, taxonomies: part.taxonomies })
		const found = await provisional.run("query", {
			all: [{ taxonomy: "people", op: "eq", value: { type: "text", text: "Clara" } }],
		})
		expect(found.total).toBe(1)
		expect(html).toContain("Original testimony stays accessible.")
		expect(html).toContain("Failed — original retained")
		expect(html).toContain("Average elapsed time")
		expect(html).toContain("&lt;script&gt;")
		expect(html).not.toContain("<script>")
		const saved = JSON.parse(readFileSync(join(output, "report.json"), "utf8")) as typeof report
		const failed = saved.rows.find((row) => row.error)!
		const recovered = {
			text: "Recovered complete memory.",
			taxonomies: {
				event_time: { type: "time", time: { unknown: true, description: "About one year before the account" } },
			},
		}
		failed.raw = JSON.stringify([recovered])
		writeFileSync(join(output, "report.json"), JSON.stringify(saved))
		const noRequest = vi.fn(() => Promise.reject(new Error("A saved valid response should not be regenerated")))
		const resumed = await auditMemorySplitting({
			source,
			output,
			model: "test",
			prompt: "Split prompt",
			split: noRequest,
			resume: true,
		})
		expect(noRequest).not.toHaveBeenCalled()
		expect(resumed.processed).toBe(2)
		expect(resumed.rows.some((row) => row.error)).toBe(false)
		expect(
			resumed.rows.find((row) => row.parts?.[0].text === recovered.text)?.parts?.[0].taxonomies.event_time,
		).toEqual([recovered.taxonomies.event_time])
		await expect(
			auditMemorySplitting({
				source,
				output,
				model: "test",
				prompt: "A different prompt",
				split: noRequest,
				resume: true,
			}),
		).rejects.toThrow("same source")
		const retryRow = resumed.rows[1]
		delete retryRow.parts
		retryRow.error = "A genuine interrupted generation"
		writeFileSync(join(output, "report.json"), JSON.stringify(resumed))
		const retry = vi.fn(() => Promise.resolve([{ text: "Retried only the failed memory.", taxonomies: {} }]))
		await auditMemorySplitting({
			source,
			output,
			model: "test",
			prompt: "Split prompt",
			split: retry,
			resume: true,
		})
		expect(retry).toHaveBeenCalledTimes(1)
		expect(files(source)).toEqual(before)
		const snapshot = join(output, "snapshot", "records", Object.keys(report.sourceHashes)[0])
		writeFileSync(snapshot, readFileSync(snapshot, "utf8") + "\nChanged locally")
		await expect(
			auditMemorySplitting({
				source,
				output,
				model: "test",
				prompt: "Split prompt",
				split: noRequest,
				resume: true,
			}),
		).rejects.toThrow("Snapshot changed")
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})
it("rejects malformed or fabricated-ID metadata rather than silently losing it", () => {
	for (const value of [
		[],
		["Legacy text only"],
		[{ text: "A memory.", taxonomies: null }],
		[{ text: "A memory.", taxonomies: { people: ["Clara"] } }],
		[{ text: "A memory.", taxonomies: { people: [{ type: "reference", ref: "invented" }] } }],
		[{ text: "A memory.", taxonomies: { event_time: [{ type: "time", time: { date: "2011-02-30" } }] } }],
		[{ text: "A memory.", taxonomies: { event_time: [{ type: "time", time: { date: "2011", unknown: true } }] } }],
		[{ text: "A memory.", taxonomies: {}, sources: [{ role: "user" }] }],
	])
		expect(() => parseSplitMemories(JSON.stringify(value))).toThrow()
	const valid = [
		{
			text: "A complete memory.",
			taxonomies: {
				people: [{ type: "text", text: "Clara" }],
				event_time: [{ type: "time", time: { unknown: true, description: "April 6; year not given" } }],
			},
		},
	]
	expect(parseSplitMemories("```json\n" + JSON.stringify(valid) + "\n```")).toEqual(valid)
})

it("normalizes a single typed event_time value into the native array without changing its meaning", () => {
	const time = {
		type: "time",
		time: { unknown: true, description: "first lot about 1 year before the account; exact dates not given" },
	}
	const parts = parseSplitMemories(
		JSON.stringify([{ text: "An account with relative timing.", taxonomies: { event_time: time } }]),
	)
	expect(parts[0].taxonomies.event_time).toEqual([time])
})
it("accepts native numeric, boolean and list metadata and empty categories", () => {
	const parts = [
		{
			text: "Aristeidis invests gradually.",
			taxonomies: {
				monthly_euros: [{ type: "number", number: 1000 }],
				retirement: [{ type: "boolean", boolean: true }],
				positions: [{ type: "list", items: [{ type: "text", text: "CATL" }] }],
				people: [],
			},
		},
	]
	expect(parseSplitMemories(JSON.stringify(parts))).toEqual(parts)
})
it.each(["stop", "length"])(
	"sends only the prompt and memory with xhigh and handles finish_reason %s",
	async (finish) => {
		const requests: Record<string, unknown>[] = []
		const server = createServer((req, res) => {
			let text = ""
			req.on("data", (b: Buffer) => {
				text += b.toString()
			})
			req.on("end", () => {
				requests.push(JSON.parse(text) as Record<string, unknown>)
				res.writeHead(200, { "content-type": "text/event-stream" })
				res.end(
					"data: " +
						JSON.stringify({
							id: "split",
							choices: [
								{
									index: 0,
									delta: {
										content: JSON.stringify([
											{
												text: "A standalone memory.",
												taxonomies: { people: [{ type: "text", text: "Clara" }] },
											},
										]),
									},
									finish_reason: finish,
								},
							],
						}) +
						"\n\ndata: [DONE]\n\n",
				)
			})
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		try {
			const address = server.address()
			if (!address || typeof address === "string") throw new Error("Missing test port")
			const split = memorySplitter(
				{
					llmBaseUrl: `http://127.0.0.1:${address.port}/v1`,
					llmApiKey: "test",
					defaultModel: "configured-main-model",
					workspace: "/tmp",
					mcpServers: [],
				},
				"Exact test prompt",
			)
			if (finish === "length") await expect(split("Only this memory.")).rejects.toThrow("output limit")
			else
				expect(await split("Only this memory.")).toEqual([
					{ text: "A standalone memory.", taxonomies: { people: [{ type: "text", text: "Clara" }] } },
				])
			expect(requests).toHaveLength(1)
			expect(requests[0]).toMatchObject({
				model: "configured-main-model",
				reasoning_effort: "xhigh",
				messages: [
					{ role: "system", content: "Exact test prompt" },
					{ role: "user", content: "Only this memory." },
				],
			})
			expect(requests[0].tools).toBeUndefined()
			expect(requests[0].max_tokens).toBe(64000)
			expect(requests[0].chat_template_kwargs).toBeUndefined()
		} finally {
			server.closeAllConnections()
			await new Promise<void>((resolve) => server.close(() => resolve()))
		}
	},
)

it("rejects metadata that the native engine cannot publish, before a write plan is accepted", () => {
	const response = (taxonomies: unknown) => JSON.stringify([{ text: "One complete memory.", taxonomies }])
	expect(() =>
		parseSplitMemories(response({ time: [{ type: "time", time: { start: "2021", end: "2020" } }] })),
	).toThrow("Invalid metadata")
	expect(() => parseSplitMemories(response({ people: [], " people ": [] }))).toThrow("Invalid metadata")
	let nested: unknown = { type: "text", text: "An entity" }
	for (let i = 0; i < 17; i++) nested = { type: "list", items: [nested] }
	expect(() => parseSplitMemories(response({ entities: [nested] }))).toThrow("Invalid metadata")
	expect(
		parseSplitMemories(response({ time: [{ type: "time", time: { start: "2020-12", end: "2020" } }] })),
	).toHaveLength(1)
})
