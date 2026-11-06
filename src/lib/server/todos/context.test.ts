import { getTodoHandle } from "./store"
import { prepareSystemContext } from "../chat/system-context"
import { renameSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"

async function todoContext(): Promise<string> {
	const frame = await prepareSystemContext({
		settings: {
			defaultModel: "fixture",
			llmBaseUrl: "http://unused",
			llmApiKey: "",
			workspace: "/tmp",
			mcpServers: [],
		},
		workspace: "/tmp",
	})
	return frame.snapshot.values?.TODOS as string
}
import { expect, it } from "vitest"

it("offers the latest ten open reminders, excludes completed/archived items, and preserves bodies", async () => {
	const handle = getTodoHandle()
	const active = await Promise.all(
		Array.from(
			{ length: 12 },
			async (_, i) =>
				await handle.createItem({ title: `Reminder ${i}`, description: `Self-contained thought ${i}` }),
		),
	)
	await handle.createItem({ title: "Completed", done: true })
	await handle.createItem({ title: "Archived", archived: true })
	const result = await todoContext()
	const rows = result.split("\n").map((line) => JSON.parse(line) as { id: number; title: string })
	expect(rows).toHaveLength(10)
	expect(rows[0].id).toBe(active.at(-1)!.id)
	expect(result).not.toContain("Completed")
	expect(result).not.toContain("Archived")
	expect(result).toContain("Self-contained thought 11")
	await handle.updateItem(active.at(-1)!.id, { done: true })
	expect(await todoContext()).not.toContain('"title":"Reminder 11"')
})
it("reports an unreadable reminder store without assuming it is empty or changing it", async () => {
	const handle = getTodoHandle()
	for (const item of handle.queryItems()) handle.deleteItem(item.id)
	const path = join(CLARA_DIR, "shared", "todos")
	renameSync(path, path + ".unavailable")
	writeFileSync(path, "Unavailable")
	try {
		expect(await todoContext()).toContain("temporarily unavailable")
	} finally {
		rmSync(path)
		renameSync(path + ".unavailable", path)
	}
	expect(await todoContext()).toBe("")
})
