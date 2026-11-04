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
			const child = spawnSync(process.execPath, [join(root, "scripts/configure-songya.mjs"), ...args], {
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
		expect(getMcpToolCatalog([handle])).toHaveLength(10)
		expect(getMcpToolCatalog([handle]).map((tool) => tool.name)).toContain("mcp__songya__prepare_memory")
		const prepared = await callMCPToolByRawName(handle, "prepare_memory", {
			original_text: "A temporary test memory.",
		})
		expect(prepared).toContain('"key": "capture_')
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
					refs: Record<string, string>
					matches: { id: string; user?: string }[]
					user?: string
					text?: string
				}
			}
			return envelope.data
		}
		const ari = await call("ari", "save_memory", {
			key: "ari-capture",
			changes: [
				{ ref: "john", kind: "entities", fields: { name: "John" } },
				{ ref: "episode", body: "Ari's coffee with John" },
				{ ref: "story", kind: "stories" },
			],
			stories: [{ story: "$story", members: ["$episode"] }],
		})
		const bob = await call("bob", "save_memory", {
			key: "bob-capture",
			changes: [{ ref: "episode", body: "Bob's coffee with John" }],
		})
		const ariView = await call("ari", "search_memory", {})
		expect(ariView.matches).toHaveLength(3)
		expect(ariView.matches.some((match) => match.id === bob.refs.episode)).toBe(false)
		expect(ariView.matches.find((match) => match.id === ari.refs.john)?.user).toBeUndefined()
		const bobView = await call("bob", "search_memory", {})
		expect(bobView.matches).toHaveLength(2)
		expect(bobView.matches.some((match) => match.id === ari.refs.john)).toBe(true)
		expect((await call("ari", "search_memory", { user: "all" })).matches).toHaveLength(4)
		expect((await call("bob", "search_memory", { user: "ari" })).matches).toHaveLength(3)
		expect(await call("ari", "read_memory", { id: bob.refs.episode, view: "body" })).toMatchObject({
			user: "bob",
			text: "Bob's coffee with John",
		})
		expect(await call("bob", "compose_story", { id: ari.refs.story })).toMatchObject({ user: "ari" })
		expect(saved.memoryStore).toEqual(original.memoryStore)
	} finally {
		await lease?.release()
		await shutdownPool()
		rmSync(home, { recursive: true, force: true })
	}
})
