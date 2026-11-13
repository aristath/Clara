const json = (value) => JSON.stringify(value, null, 2)
const record = (value) => (value !== null && typeof value === "object" && !Array.isArray(value) ? value : null)
/** Keep ordinary text readable and preserve every field on structured request parts. */
export function contextMessageView(value) {
	const message = record(value)
	return {
		role: typeof message?.role === "string" ? message.role : "message",
		parts: Array.isArray(message?.content)
			? message.content.map((part) => {
					const item = record(part)
					return item?.type === "text" && typeof item.text === "string" && Object.keys(item).length === 2
						? item.text
						: json(part)
				})
			: [typeof message?.content === "string" ? message.content : json(message ? message.content : value)],
		other: message
			? Object.fromEntries(Object.entries(message).filter(([key]) => key !== "role" && key !== "content"))
			: null,
	}
}
