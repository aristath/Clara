import { expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import type { MCPServerConfig } from "$lib/types/settings"
import { appRoot } from "../core/app-root"
import { runWithUserContext } from "../core/users"
import { acquireMcpPool, shutdownPool } from "./mcp-pool"
import { callMCPToolByRawName, getMcpToolCatalog } from "./mcp"

it("registers sōngyā alongside existing memories and exposes complete real MCP results", async () => {
	const home = mkdtempSync(join(tmpdir(), "clara-songya-"))
	let lease: Awaited<ReturnType<typeof acquireMcpPool>> | undefined
	try {
		const root = appRoot()
		const settingsPath = join(home, ".clara/shared/settings.json")
		mkdirSync(join(home, ".clara/shared"), { recursive: true })
		const original = {
			mcpServers: [{ name: "other", command: "other-server", args: ["keep"] }],
			memoryStore: { userId: "existing", collectionName: "keep" },
			future: { keep: true },
		}
		writeFileSync(settingsPath, JSON.stringify(original))
		const configure = (...args: string[]) => {
			const child = spawnSync(join(root, ".bin/clara-configure"), ["songya", ...args], {
				cwd: root,
				env: { ...process.env, HOME: home },
				encoding: "utf8",
				timeout: 10000,
			})
			expect(child.status, child.stderr).toBe(0)
			return JSON.parse(readFileSync(settingsPath, "utf8")) as typeof original & { mcpServers: MCPServerConfig[] }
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
		lease = await acquireMcpPool([saved.mcpServers[1]])
		expect(lease.states()).toEqual([expect.objectContaining({ name: "songya", status: "available" })])
		const handle = lease.handles()[0]
		expect(getMcpToolCatalog([handle]).length).toBeGreaterThanOrEqual(20)
		expect(getMcpToolCatalog([handle]).map((tool) => tool.name)).toEqual(
			expect.arrayContaining([
				"mcp__songya__prepare_memory",
				"mcp__songya__list_files",
				"mcp__songya__read_file",
				"mcp__songya__attach_file",
				"mcp__songya__replace_file",
				"mcp__songya__remove_file",
			]),
		)
		const prepared = await callMCPToolByRawName(handle, "prepare_memory", {
			text: "A temporary test memory.",
		})
		expect(prepared).not.toContain('"key"')
		expect(prepared).toContain('"matches": []')
		expect(prepared).toContain('"query": "A temporary test memory."')
		const found = await callMCPToolByRawName(handle, "search_memory", {})
		expect(found).toContain('"matches": []')
		const call = async (actor: string, name: string, args: Record<string, unknown>) => {
			const result = await runWithUserContext(actor, () => callMCPToolByRawName(handle, name, args))
			expect(typeof result).toBe("string")
			const text = result as string
			const envelope = JSON.parse(text.slice(text.indexOf("\n") + 1)) as {
				data: {
					id: string
					matches: { id: string; user?: string }[]
					user?: string
					text?: string
				}
			}
			return envelope.data
		}
		const john = await call("user-1", "save_entity", { create: true, name: "John", type: "person" })
		const userOne = await call("user-1", "save_memory", {
			text: "A coffee with John",
			relations: [{ type: "related_to", target: john.id }],
		})
		const story = await call("user-1", "save_story", {
			title: "Coffee story",
			relations: [{ type: "related_to", target: userOne.id }],
		})
		const userTwo = await call("user-2", "save_memory", {
			text: "Mary's coffee with John",
			relations: [{ type: "related_to", target: "John" }],
		})
		const userOneView = await call("user-1", "search_memory", {})
		expect(userOneView.matches).toHaveLength(3)
		expect(userOneView.matches.some((match) => match.id === userTwo.id)).toBe(false)
		expect(userOneView.matches.find((match) => match.id === john.id)?.user).toBeUndefined()
		const userTwoView = await call("user-2", "search_memory", {})
		expect(userTwoView.matches).toHaveLength(2)
		expect(userTwoView.matches.some((match) => match.id === john.id)).toBe(true)
		expect((await call("user-1", "search_memory", { user: "all" })).matches).toHaveLength(4)
		expect((await call("user-2", "search_memory", { user: "user-1" })).matches).toHaveLength(3)
		const userOneRecall = await call("user-1", "recall_memory", { text: "John" })
		expect(userOneRecall.text).toContain("A coffee with John")
		expect(userOneRecall.text).not.toContain("Mary's coffee with John")
		const allRecall = await call("user-1", "recall_memory", { text: "John", user: "all" })
		expect(allRecall.text).toContain("A coffee with John")
		expect(allRecall.text).toContain("Mary's coffee with John")
		expect(await call("user-1", "read_memory", { id: userTwo.id, view: "body" })).toMatchObject({
			user: "user-2",
			text: "Mary's coffee with John",
		})
		expect(await call("user-2", "compose_story", { id: story.id })).toMatchObject({ user: "user-1" })
		// Updating from another profile must not move a memory or story between collections.
		expect(await call("user-1", "save_memory", { id: userTwo.id, append: "Another detail." })).toMatchObject({
			user: "user-2",
		})
		expect(await call("user-2", "save_story", { id: story.id, append: "An introduction." })).toMatchObject({
			user: "user-1",
		})
		expect(
			await call("user-1", "save_memory", { id: userTwo.id, user: "clara", append: "Reviewed ownership change." }),
		).toMatchObject({ user: "clara" })
		expect(saved.memoryStore).toEqual(original.memoryStore)
	} finally {
		await lease?.release()
		await shutdownPool()
		rmSync(home, { recursive: true, force: true })
	}
})
