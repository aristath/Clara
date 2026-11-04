import { expect, it } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { spawnSync } from "node:child_process"
import type { MCPServerConfig } from "$lib/types/settings"
import { appRoot } from "../core/app-root"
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
			args: ["--store", join(home, ".clara/songya")],
		})
		const store = join(home, "reviewed-store")
		configure(store)
		const saved = configure()
		expect(saved.mcpServers).toHaveLength(2)
		expect(saved.mcpServers[1].args).toEqual(["--store", store])
		expect(existsSync(join(home, ".clara/songya"))).toBe(false)
		lease = await acquireMcpPool([saved.mcpServers[1]])
		expect(lease.states()).toEqual([expect.objectContaining({ name: "songya", status: "available" })])
		const handle = lease.handles()[0]
		expect(getMcpToolCatalog([handle])).toHaveLength(10)
		expect(getMcpToolCatalog([handle]).map((tool) => tool.name)).toContain("mcp__songya__prepare_memory")
		const prepared = await callMCPToolByRawName(handle, "prepare_memory", { account: "A temporary test account." })
		expect(prepared).toContain('"key": "capture_')
		expect(prepared).toContain('"matches": []')
		const found = await callMCPToolByRawName(handle, "search_memory", {})
		expect(found).toContain('"matches": []')
		expect(saved.memoryStore).toEqual(original.memoryStore)
	} finally {
		await lease?.release()
		await shutdownPool()
		rmSync(home, { recursive: true, force: true })
	}
})
