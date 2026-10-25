import { it, expect, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, lstatSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { createHash } from "node:crypto"
import { MarkdownMemoryEngine } from "./markdown-engine"
import { createMemoryRecord } from "./records"
import { auditMemoryConsolidation, snapshotMemories } from "./consolidation-audit"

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
it.each(["KEEP_BOTH", "COMBINE"] as const)(
	"checks only the closest other memory with %s and writes only the separate report/snapshot",
	async (action) => {
		const dir = mkdtempSync(join(tmpdir(), "clara-audit-test-")),
			source = join(dir, "source"),
			output = join(dir, "report")
		const server = createServer((req, res) => {
			let text = ""
			req.on("data", (b: Buffer) => {
				text += b.toString()
			})
			req.on("end", () => {
				const b = JSON.parse(text) as { input: string[] }
				res.setHeader("content-type", "application/json")
				res.end(JSON.stringify({ data: b.input.map((_, index) => ({ index, embedding: [1, 0] })) }))
			})
		})
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
		const address = server.address()
		if (!address || typeof address === "string") throw new Error("No port")
		try {
			const engine = new MarkdownMemoryEngine(source)
			await createMemoryRecord(
				engine,
				{ body: 'A <script>alert("x")</script> memory. Last detail must remain.' },
				{ original_account: "Exact original testimony." },
			)
			await createMemoryRecord(engine, { body: "A complementary memory about the same experience." })
			await createMemoryRecord(engine, { body: "A third memory must not be tried as a fallback." })
			const before = files(source)
			const combined = "A full proposed combination, preserving all details."
			const judge = vi
				.fn()
				.mockImplementation((existing: string) =>
					Promise.resolve(
						existing === combined
							? { action: "KEEP_EXISTING", reason: "All present" }
							: action === "COMBINE"
								? { action, reason: "Complementary", memory: combined }
								: { action, reason: "Distinct memories" },
					),
				)
			const report = await auditMemoryConsolidation({
				source,
				output,
				model: "test",
				prompt: "A short prompt.",
				embedding: { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test", dimensions: 2 },
				judge,
			})
			expect(report.records).toBe(3)
			expect(report.processed).toBe(3)
			expect(report.sourceUnchanged).toBe(true)
			expect(files(source)).toEqual(before)
			expect(report.rows).toHaveLength(3)
			expect(new Set(report.rows.map((row) => row.memory.record.id)).size).toBe(3)
			expect(report.rows.every((row) => row.rank === 1)).toBe(true)
			expect(judge).toHaveBeenCalledTimes(action === "COMBINE" ? 9 : 3)
			const html = readFileSync(join(output, "report.html"), "utf8")
			expect(html.match(/<th>/g)).toHaveLength(4)
			expect(html).toContain("Last detail must remain.")
			expect(html).toContain("Exact original testimony.")
			expect(html).not.toContain("<script>")
			expect(html).toContain("&lt;script&gt;")
			if (action === "COMBINE") expect(html).toContain(combined)
		} finally {
			server.closeAllConnections()
			await new Promise<void>((r) => server.close(() => r()))
			rmSync(dir, { recursive: true, force: true })
		}
	},
)
it("refuses an audit output inside or above the source collection", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-audit-overlap-"))
	mkdirSync(join(root, "records"))
	try {
		expect(() => snapshotMemories(root, join(root, "report"))).toThrow("separate")
		expect(() => snapshotMemories(root, root)).toThrow("separate")
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
