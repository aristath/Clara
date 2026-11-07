import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { rmSync } from "node:fs"
import { SUBCONSCIOUS_TOPICS_DIR } from "../autonomy/topics"
import { testTool, settleTestTools } from "./native-tool-test-support"
import { getBuiltinToolCatalog } from "./registry"
import { createRunToolExposure } from "../chat/tool-exposure"
import type { ToolPermissionScope } from "./permissions"
function exposedTools(permissionScope: ToolPermissionScope) {
	return createRunToolExposure({
		permissionScope,
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
	}).availableDefinitions!()
}
import { reloadAutonomyTimers } from "../autonomy/service"
vi.mock("../autonomy/service", () => ({ reloadAutonomyTimers: vi.fn(() => Promise.resolve()) }))
beforeEach(() => {
	rmSync(SUBCONSCIOUS_TOPICS_DIR, { recursive: true, force: true })
	vi.clearAllMocks()
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		rmSync(SUBCONSCIOUS_TOPICS_DIR, { recursive: true, force: true })
	}
})
const execute = testTool("subconscious_topics").execute
it("lets Clara manage exact topic files and reloads scheduling after changes", async () => {
	const text = "# Garden\n\nWhat do I want to explore?\n"
	expect(await execute({ action: "list" })).toMatchObject({ ok: true, data: { topics: [] } })
	await execute({ action: "create", name: "garden.md", content: text })
	expect(await execute({ action: "read", name: "garden.md" })).toMatchObject({ text })
	expect(await execute({ action: "list" })).toMatchObject({ data: { topics: [{ name: "garden.md" }] } })
	await expect(execute({ action: "create", name: "garden.md", content: "overwrite" })).rejects.toThrow()
	await execute({ action: "update", name: "garden.md", content: "New questions.\n\nNew sources.\n" })
	expect(await execute({ action: "read", name: "garden.md" })).toMatchObject({
		text: "New questions.\n\nNew sources.\n",
	})
	expect(await execute({ action: "delete", name: "garden.md" })).toMatchObject({ data: { deleted: true } })
	await expect(execute({ action: "read", name: "garden.md" })).rejects.toThrow("does not exist")
	expect(reloadAutonomyTimers).toHaveBeenCalledTimes(3)
})
it("is discoverable in foreground and private autonomy with normal permissions", () => {
	for (const profile of ["chat", "inner_autonomy"] as const) {
		const tools = exposedTools({ profile, settings: {} })
		expect(tools.some((t) => t.type === "function" && t.function.name === "subconscious_topics")).toBe(true)
	}
	expect(getBuiltinToolCatalog().find((t) => t.name === "subconscious_topics")?.category).toBe("Subconscious topics")
})
