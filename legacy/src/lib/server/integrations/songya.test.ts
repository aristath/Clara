import { expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import type { MCPServerConfig } from "../../../../apps/clara-ui/src/browser/index.js"

// The actual configuration utility and independent MCP protocol need no Clara
// application adapter. Native invocation-user/default policy has its own checks.
it("preserves existing settings while configuring Songya and exposes its complete real MCP contracts", async () => {
	const home = mkdtempSync(join(tmpdir(), "clara-songya-"))
	const client = new Client({ name: "clara-songya-fixture", version: "1" })
	try {
		const root = resolve(import.meta.dirname, "../../../..")
		const path = join(home, ".clara/shared/settings.json")
		mkdirSync(join(home, ".clara/shared"), { recursive: true })
		const original = {
			mcpServers: [{ name: "other", command: "other-server", args: ["keep"] }],
			memoryStore: { userId: "existing", collectionName: "keep" },
			future: { keep: true },
		}
		writeFileSync(path, JSON.stringify(original))
		const configure = (...args: string[]) => {
			const child = spawnSync(join(root, ".bin/clara-configure"), ["songya", ...args], {
				cwd: root,
				env: { ...process.env, HOME: home },
				encoding: "utf8",
				timeout: 10000,
			})
			expect(child.status, child.stderr).toBe(0)
			return JSON.parse(readFileSync(path, "utf8")) as typeof original & { mcpServers: MCPServerConfig[] }
		}
		const first = configure()
		expect(first.memoryStore).toEqual(original.memoryStore)
		expect(first.future).toEqual(original.future)
		expect(first.mcpServers[0]).toEqual(original.mcpServers[0])
		expect(first.mcpServers).toHaveLength(2)
		expect(first.mcpServers[1]).toMatchObject({
			name: "songya",
			command: join(root, ".bin/songya-mcp"),
			args: ["--store", join(home, ".clara/memory")],
		})
		const store = join(home, "reviewed-store")
		configure(store)
		const saved = configure()
		expect(saved.mcpServers).toHaveLength(2)
		expect(saved.mcpServers[1].args).toEqual(["--store", store])
		expect(existsSync(join(home, ".clara/memory"))).toBe(false)
		await client.connect(
			new StdioClientTransport({ command: saved.mcpServers[1].command, args: saved.mcpServers[1].args }),
		)
		const { tools } = await client.listTools()
		expect(tools.length).toBeGreaterThanOrEqual(20)
		expect(tools.map((tool) => tool.name)).toEqual(
			expect.arrayContaining([
				"prepare_memory",
				"list_files",
				"read_file",
				"attach_file",
				"replace_file",
				"remove_file",
			]),
		)
		let key = 0
		async function call(name: string, args: Record<string, unknown> = {}) {
			const result = await client.callTool({
				name,
				arguments: args,
				_meta: { "songya/request-key": `fixture:${key++}` },
			})
			expect(result.isError, JSON.stringify(result)).not.toBe(true)
			return (
				result.structuredContent as {
					data: { id: string; matches: { id: string; user?: string }[]; text?: string; user?: string }
				}
			).data
		}
		const prepared = await call("prepare_memory", { text: "A temporary test memory.", user: "user-1" })
		expect(prepared).not.toHaveProperty("key")
		expect(prepared).toMatchObject({ matches: [], query: "A temporary test memory." })
		expect(await call("search_memory", { user: "user-1" })).toMatchObject({ matches: [] })
		const john = await call("save_entity", { create: true, name: "John", type: "person", type_user: "user-1" })
		const userOne = await call("save_memory", {
			text: "A coffee with John",
			user: "user-1",
			relations: [{ type: "related_to", target: john.id }],
		})
		const story = await call("save_story", {
			title: "Coffee story",
			user: "user-1",
			relations: [{ type: "related_to", target: userOne.id }],
		})
		const userTwo = await call("save_memory", {
			text: "Mary's coffee with John",
			user: "user-2",
			relations: [{ type: "related_to", target: "John" }],
		})
		const ariView = await call("search_memory", { user: "user-1" })
		expect(ariView.matches).toHaveLength(3)
		expect(ariView.matches.some((match) => match.id === userTwo.id)).toBe(false)
		expect(ariView.matches.find((match) => match.id === john.id)?.user).toBeUndefined()
		const bobView = await call("search_memory", { user: "user-2" })
		expect(bobView.matches).toHaveLength(2)
		expect(bobView.matches.some((match) => match.id === john.id)).toBe(true)
		expect((await call("search_memory", { user: "all" })).matches).toHaveLength(4)
		expect((await call("search_memory", { user: "user-1" })).matches).toHaveLength(3)
		const ariRecall = await call("recall_memory", { text: "John", user: "user-1" })
		expect(ariRecall.text).toContain("A coffee with John")
		expect(ariRecall.text).not.toContain("Mary's coffee with John")
		const allRecall = await call("recall_memory", { text: "John", user: "all" })
		expect(allRecall.text).toContain("A coffee with John")
		expect(allRecall.text).toContain("Mary's coffee with John")
		expect(await call("read_memory", { id: userTwo.id, view: "body" })).toMatchObject({
			user: "user-2",
			text: "Mary's coffee with John",
		})
		expect(await call("compose_story", { id: story.id })).toMatchObject({ user: "user-1" })
		expect(await call("save_memory", { id: userTwo.id, append: "Another detail." })).toMatchObject({ user: "user-2" })
		expect(await call("save_story", { id: story.id, append: "An introduction." })).toMatchObject({ user: "user-1" })
		expect(
			await call("save_memory", { id: userTwo.id, user: "clara", append: "Reviewed ownership change." }),
		).toMatchObject({ user: "clara" })
		expect(saved.memoryStore).toEqual(original.memoryStore)
	} finally {
		await client.close()
		rmSync(home, { recursive: true, force: true })
	}
})
