import { getTodoHandle, type TodoHandle } from "./store"

export const RECENT_TODO_CONTEXT_ITEMS = 10

/** A small view of shared open reminders; never a new request or a prescribed agenda. */
export function todoContext(handle?: TodoHandle): string {
	try {
		const items = (handle ?? getTodoHandle()).queryItems({ done: false, archived: false })
		const recent = items
			.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
			.slice(0, RECENT_TODO_CONTEXT_ITEMS)
		return recent
			.map((item) =>
				JSON.stringify({
					id: item.id,
					title: item.title,
					description: item.description,
					...(item.dueAt ? { due: item.dueAt } : {}),
				}),
			)
			.join("\n")
	} catch {
		return "Shared TODO reminders are temporarily unavailable; no items were changed."
	}
}
