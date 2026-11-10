import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { runWithUserContext } from "../core/users"
import { acquireMcpPool, shutdownPool } from "../integrations/mcp-pool"
import { callMCPToolByRawName } from "../integrations/mcp"
import { toolResultToText } from "../tools/types"
import { createRunToolExposure } from "./tool-exposure"
import { testToolContext } from "../tools/native-tool-test-support"

it("delivers Songya guidance and saves its direct example through Clara's actual MCP interface", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-songya-"))
	const config = { name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", directory] }
	const lease = await acquireMcpPool([config])
	try {
		const exposure = createRunToolExposure({
			toolContext: testToolContext(),
			mcpLease: lease,
			mcpServers: [config],
		})
		const discovered = JSON.parse(
			toolResultToText(
				await runWithUserContext("user-1", () => exposure.execute("tools_list", { group: "mcp:songya" })),
			),
		) as { status: string; instructions: { text: string }[] }
		expect(discovered.status).toBe("listed")
		const guide = discovered.instructions[0].text
		expect(guide).toContain('Clara supplies user "user-1" automatically')
		const userTwo = JSON.parse(
			toolResultToText(
				await runWithUserContext("user-2", () => exposure.execute("tools_list", { group: "mcp:songya" })),
			),
		) as { instructions: { text: string }[] }
		expect(userTwo.instructions[0].text).toContain('Clara supplies user "user-2" automatically')
		expect(userTwo.instructions[0].text).not.toContain('Clara supplies user "user-1" automatically')
		expect(guide).toContain("description is a short identification")
		expect(guide).toContain("one event WITH its details, or a standalone fact or preference")
		const tools = exposure.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function] : []))
		for (const name of ["save_memory", "save_entity", "save_topic", "save_story", "organize_memory"]) {
			const tool = tools.find((tool) => tool.name === `mcp__songya__${name}`)!
			expect(tool).toBeDefined()
			for (const technical of ['"changes"', '"ref"', '"revision"', '"key"'])
				expect(JSON.stringify(tool.parameters)).not.toContain(technical)
		}
		const saveTool = tools.find((tool) => tool.name === "mcp__songya__save_memory")!
		expect(saveTool.parameters).toHaveProperty("properties.text")
		expect(saveTool.parameters).toHaveProperty("examples")
		const entityTool = tools.find((tool) => tool.name === "mcp__songya__save_entity")!
		expect(entityTool.parameters).toHaveProperty("properties.create")
		const example = JSON.parse(
			guide.split("Example: call save_memory with this JSON:\n")[1].split("\n")[0],
		) as Record<string, unknown> & {
			text: string
		}
		const decode = <T>(result: Parameters<typeof toolResultToText>[0]): T => {
			const text = toolResultToText(result)
			const envelope = JSON.parse(text.slice(text.indexOf("{"))) as { status: string; data: T }
			expect(envelope.status).toBe("ok")
			return envelope.data
		}
		const saved = decode<{
			status: string
			outcome: string
			id: string
			relations: { target: string; name: string }[]
		}>(await runWithUserContext("user-1", () => exposure.execute("mcp__songya__save_memory", example)))
		expect(saved.status).toBe("committed")
		expect(saved.outcome).toBe("created")
		expect(saved.relations.map((entity) => entity.name).sort()).toEqual(["Alex", "Cedar Café", "Sam"])
		const recall = decode<{ text: string; truncated: boolean }>(
			await runWithUserContext("user-1", () => exposure.execute("mcp__songya__recall_memory", { text: "Alex" })),
		)
		expect(recall.text).toContain(example.text)
		expect(recall.text).toContain(saved.id)
		expect(recall.truncated).toBe(false)
		const body = decode<{ text: string }>(await exposure.execute("mcp__songya__read_memory", { id: saved.id }))
		expect(body.text).toBe(example.text)
		const read = decode<{ text: string }>(
			await exposure.execute("mcp__songya__read_memory", { id: saved.id, view: "source" }),
		)
		expect(read.text).toContain("user: user-1")
		for (const entity of saved.relations) expect(read.text).toContain(entity.target)
		expect(read.text).toContain(example.text)
		expect(readFileSync(join(directory, "memories", `${saved.id}/record.md`), "utf8")).toBe(read.text)

		const enriched = decode<{ outcome: string; text: string; time: { date: string }; relations: unknown[] }>(
			await exposure.execute("mcp__songya__save_memory", {
				id: saved.id,
				append: "They first tried it on 31 December 2024.",
				time: { date: "2024-12-31" },
			}),
		)
		expect(enriched.outcome).toBe("updated")
		expect(enriched.text).toBe(`${example.text}\n\nThey first tried it on 31 December 2024.`)
		expect(enriched.time).toEqual({ date: "2024-12-31", earliest: null, latest: null })
		expect(enriched.relations).toEqual(saved.relations)
		const memoryPath = join(directory, "memories", `${saved.id}/record.md`)
		const beforeUnchanged = readFileSync(memoryPath, "utf8")
		const unchanged = decode<{ outcome: string; changed_fields: string[]; diagnostics: { message: string }[] }>(
			await exposure.execute("mcp__songya__save_memory", { id: saved.id, user: "user-1" }),
		)
		expect(unchanged.outcome).toBe("unchanged")
		expect(unchanged.changed_fields).toEqual([])
		expect(unchanged.diagnostics.some((item) => item.message.includes("Nothing changed"))).toBe(true)
		expect(readFileSync(memoryPath, "utf8")).toBe(beforeUnchanged)

		// Retries use Clara's invocation metadata; the model never supplies a key.
		const capture = (invocationId: string) =>
			runWithUserContext("user-1", async () =>
				decode<{ id: string; relations: { target: string }[] }>(
					await callMCPToolByRawName(
						lease.handles()[0],
						"save_memory",
						example,
						undefined,
						undefined,
						invocationId,
					),
				),
			)
		const first = await capture("run:call")
		const retry = await capture("run:call")
		const next = await capture("run:next")
		expect(retry.id).toBe(first.id)
		expect(next.id).not.toBe(first.id)
		expect(retry.relations).toEqual(first.relations)
		expect(next.relations).toEqual(first.relations)
	} finally {
		await lease.release()
		await shutdownPool()
		rmSync(directory, { recursive: true, force: true })
	}
}, 15_000)
