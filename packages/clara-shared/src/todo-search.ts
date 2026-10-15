/** The todo screen's literal substring search, shared with paginated archive reads. */
export function todoMatchesDisplaySearch(
	todo: {
		title: string
		description: string
		tags: string[]
		dueAt: { year: number; month: number; day: number; hour?: number; minute?: number } | null
	},
	query: string,
): boolean {
	const needle = query.trim().toLocaleLowerCase()
	if (!needle) return true
	const pad = (value: number) => String(value).padStart(2, "0"),
		due = todo.dueAt
	const date = due ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : ""
	const time =
		due && (due.hour !== undefined || due.minute !== undefined)
			? `${pad(due.hour ?? 0)}:${pad(due.minute ?? 0)}`
			: ""
	return [todo.title, todo.description, todo.tags.join(" "), date, time]
		.join(" ")
		.toLocaleLowerCase()
		.includes(needle)
}
