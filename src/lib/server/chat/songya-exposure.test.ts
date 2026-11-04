import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { expect, it } from "vitest"
import { runWithUserContext } from "../core/users"
import { acquireMcpPool, shutdownPool } from "../integrations/mcp-pool"
import { toolResultToText } from "../tools/types"
import { createRunToolExposure } from "./tool-exposure"

it("delivers Songya guidance and completes its example through Clara's actual MCP interface", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-songya-"))
	const config = { name: "songya", command: resolve(".bin/songya-mcp"), args: ["--store", directory] }
	const lease = await acquireMcpPool([config])
	try {
		const exposure = createRunToolExposure({ mcpLease: lease, mcpServers: [config] })
		const discovered = JSON.parse(
			toolResultToText(await exposure.execute("tools_list", { group: "mcp:songya" })),
		) as { status: string; instructions: { text: string }[] }
		expect(discovered.status).toBe("listed")
		const guide: string = discovered.instructions[0].text
		expect(guide).toContain("prepare_memory(original_text)")
		const tools = exposure.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function] : []))
		const prepare = tools.find((tool) => tool.name === "mcp__songya__prepare_memory")!
		expect(prepare.description).toContain("original text")
		expect(JSON.stringify(prepare.parameters)).toContain("The user's original words")
		expect(JSON.stringify(tools)).not.toContain('"revision"')
		const example = JSON.parse(guide.split("save_memory(")[1].split(")\n")[0]) as Record<string, unknown> & {
			original_text: string
		}
		const call = async <T>(name: string, args: Record<string, unknown>): Promise<T> => {
			const fullName = `mcp__songya__${name}`
			expect(
				exposure.visibleTools().some((tool) => tool.type === "function" && tool.function.name === fullName),
			).toBe(true)
			const result = await runWithUserContext("user-1", () => exposure.execute(fullName, args))
			exposure.completeStep!([fullName])
			const text = toolResultToText(result)
			const envelope = JSON.parse(text.slice(text.indexOf("{"))) as { status: string; data: T }
			expect(envelope.status).toBe("ok")
			return envelope.data
		}
		const prepared = await call<{ query: string; key: string }>("prepare_memory", {
			original_text: example.original_text,
		})
		expect(prepared.query).toBe(example.original_text)
		const saved = await call<{ status: string; refs: Record<string, string> }>("save_memory", {
			...example,
			key: prepared.key,
		})
		expect(saved.status).toBe("committed")
		const read = await call<{ text: string }>("read_memory", { id: saved.refs.dinner })
		expect(read.text).toContain("user: user-1")
		expect(read.text).toContain(saved.refs.john)
		expect(read.text).toContain(saved.refs.pizza)
		expect(read.text).toContain("2025-06-01")
		expect(read.text).toContain("2025-07-31")
		expect(read.text).toContain(example.original_text)
		expect(readFileSync(join(directory, "memories", `${saved.refs.dinner}.md`), "utf8")).toBe(read.text)
	} finally {
		await lease.release()
		await shutdownPool()
		rmSync(directory, { recursive: true, force: true })
	}
}, 15_000)
