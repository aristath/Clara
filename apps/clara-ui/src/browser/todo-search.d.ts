/** The todo screen's literal substring search, shared with paginated archive reads. */
export declare function todoMatchesDisplaySearch(
	todo: {
		title: string
		description: string
		tags: string[]
		dueAt: {
			year: number
			month: number
			day: number
			hour?: number
			minute?: number
		} | null
	},
	query: string,
): boolean
