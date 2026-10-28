import data from "@/vendor/gemoji/emoji.json"

export interface EmojiSuggestion {
	emoji: string
	name: string
}

/** Only a colon at a word boundary starts completion, never a URL or timestamp. */
export function emojiQuery(value: string, start: number, end: number) {
	if (start !== end) return null
	const match = /(?:^|[\s([{]):([a-z0-9_+-]+)$/i.exec(value.slice(0, start))
	if (!match) return null
	const suffix = /^[a-z0-9_+-]*:?/i.exec(value.slice(end))![0]
	return { query: match[1].toLowerCase(), start: start - match[1].length - 1, end: end + suffix.length }
}

export function findEmojis(query: string): EmojiSuggestion[] {
	return data
		.flatMap(({ emoji, aliases, tags }) => {
			const ranked = aliases
				.map((name) => ({
					name,
					score:
						name === query
							? 0
							: name.startsWith(query)
								? 1
								: name.split("_").some((word) => word.startsWith(query))
									? 2
									: name.includes(query)
										? 3
										: tags.some((tag) => tag.startsWith(query))
											? 4
											: 5,
				}))
				.sort((a, b) => a.score - b.score)
			return ranked[0].score < 5 ? [{ emoji, ...ranked[0] }] : []
		})
		.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name))
		.slice(0, 8)
}
