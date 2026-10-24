import { expect, it, vi } from "vitest"
import { createTodoStore } from "./store"
import { todoContext } from "./context"

it("offers concise open reminders while keeping their full descriptions in the store", () => {
	const handle = createTodoStore(":memory:")
	const active = Array.from({ length: 12 }, (_, i) =>
		handle.createItem({ title: `Reminder ${i}`, description: `Self-contained thought ${i}` }),
	)
	handle.createItem({ title: "Completed", done: true })
	handle.createItem({ title: "Archived", archived: true })
	const result = todoContext(handle)
	const rows = result.split("\n").map((line) => JSON.parse(line) as { id: number; title: string })
	expect(rows).toHaveLength(10)
	expect(rows[0].id).toBe(active.at(-1)!.id)
	expect(result).not.toContain("Completed")
	expect(result).not.toContain("Archived")
	expect(result).not.toContain("Self-contained thought")
	expect(handle.queryItems({}).find((item) => item.id === active.at(-1)!.id)?.description).toBe(
		"Self-contained thought 11",
	)
	handle.updateItem(active.at(-1)!.id, { done: true })
	expect(todoContext(handle)).not.toContain('"title":"Reminder 11"')
})
it("reports an unreadable reminder store without assuming it is empty or changing it", () => {
	const handle = createTodoStore(":memory:")
	const query = vi.spyOn(handle, "queryItems").mockImplementation(() => {
		throw new Error("Unavailable")
	})
	expect(todoContext(handle)).toContain("temporarily unavailable")
	query.mockRestore()
	expect(todoContext(handle)).toBe("")
})
