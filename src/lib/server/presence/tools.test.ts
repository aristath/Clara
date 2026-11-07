import { expect, it } from "vitest"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users.ts"
import { callTestTool as callBuiltinTool } from "../tools/native-tool-test-support"
import { roomContext } from "./context-test-support"

it("preserves actual tools, room context, pagination and SOUL ownership", async () => {
	async function tool(name: string, args: Record<string, unknown>, invocationId?: string) {
		const result = await callBuiltinTool(name, args, { invocationId })
		if (!result || typeof result === "string") throw new Error("Expected structured tool result")
		expect(result.ok).toBe(true)
		return result
	}
	const first = await runWithUserContext(DEFAULT_USER_ID, () =>
		tool("presence_write", { text: "  Café\nready α🐶  " }, "presence-tools-first"),
	)
	const entry = first.data!.entry as { id: string; created_at: string; text: string }
	await runWithUserContext("clara", async () => {
		const duplicate = await tool("presence_write", { text: "Cafe\u0301 ready α🐶" }, "presence-tools-other")
		expect(duplicate.data!.entry).toEqual(entry)
		expect((await tool("presence_read", { id: entry.id })).data!.entry).toEqual(entry)
		await tool("presence_write", { text: "newest state" }, "presence-tools-next")
		const page = await tool("presence_read", { limit: "1" })
		expect(page.data!.entries).toHaveLength(1)
		const older = await tool("presence_read", { limit: 1, before: page.data!.next_before })
		expect(older.data!.entries).toEqual([entry])
		const context = await roomContext(undefined, 2)
		expect(context).toContain('"newest state"')
		expect(context).toContain(JSON.stringify(entry.text))
		expect(await roomContext(undefined, 0)).toBe("Saved presence entries are not included in this context.")
	})
	await runWithUserContext("presence-other-profile", async () => {
		expect((await tool("presence_read", {})).data!.entries).toEqual([])
		expect(await roomContext()).toBe("No presence entries saved yet.")
	})
})
