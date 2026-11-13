import { normalizeContent, reasoningSegments } from "../../../browser/index.js"
/** Keep authored whitespace before deciding which pieces are activities. */
function visibleParts(parts) {
	return parts.reduce((visible, part) => {
		const previous = visible.at(-1)
		if (previous?.type === "text" && part.type === "text")
			visible[visible.length - 1] = { type: "text", text: previous.text + part.text }
		else visible.push(part)
		return visible
	}, [])
}
function tokens(parts) {
	let thinking = false
	return visibleParts(parts).flatMap((part) => {
		if (part.type !== "text") return [{ kind: "part", part }]
		const segments = reasoningSegments((thinking ? "<think>" : "") + part.text)
		thinking = segments.at(-1)?.unclosed === true
		return segments.map((segment) =>
			segment.type === "REASONING"
				? { kind: "thinking", text: segment.body }
				: { kind: "part", part: { ...part, text: segment.body } },
		)
	})
}
/** Tool receipts between prose remain in place; standalone actions join the activity disclosure. */
function inProse(items, index) {
	const item = items[index]
	if (item.kind !== "part" || (item.part.type !== "tool_call" && item.part.type !== "tool_result")) return false
	const sides = [-1, 1].map((direction) => {
		for (let next = index + direction; next >= 0 && next < items.length; next += direction) {
			const token = items[next]
			if (token.kind !== "part") return false
			if (token.part.type === "tool_call" || token.part.type === "tool_result") continue
			if (token.part.type !== "text") return false
			const paragraphs = token.part.text.split(/\n\s*\n/)
			if ((direction < 0 ? paragraphs.at(-1) : paragraphs[0]).trim()) return true
			if (paragraphs.length > 1) return false
		}
		return false
	})
	return item.part.type === "tool_call" && item.part.name === "play_sfx" ? sides.some(Boolean) : sides.every(Boolean)
}
/** Display projection only: original messages, indexes, and part payloads stay untouched. */
export function groupMessageActivities(sources, { isRunning, activeIndex }) {
	let pending = null
	const rows = []
	for (const source of sources) {
		const row = { ...source, parts: [], activityOnly: true }
		if (source.message.role !== "assistant") {
			pending = null
			rows.push({ ...row, parts: source.message.content.parts, activityOnly: false })
			continue
		}
		const context = normalizeContent(source.message.content).parts
		const items = tokens(context)
		if (
			!items.some((item) => item.kind === "thinking" || item.part.type !== "text" || item.part.text.trim()) &&
			source.index === activeIndex
		)
			items.push({ kind: "thinking", text: "" })
		const identity = source.message.clientKey ?? source.message.id ?? source.index
		for (const [index, item] of items.entries()) {
			const part = item.kind === "part" ? item.part : null
			const action = part?.type === "tool_call" || part?.type === "tool_result"
			if (item.kind === "thinking" || (action && !inProse(items, index))) {
				const key = `${identity}:${index}`
				if (!pending) {
					pending = { key, entries: [], processing: false }
					row.parts.push({ type: "activity_group", group: pending })
				}
				const base = { key, owner: source.index, context }
				if (item.kind === "thinking") pending.entries.push({ ...base, kind: "thinking", text: item.text })
				else if (part && (part.type === "tool_call" || part.type === "tool_result")) {
					const previous = pending.entries.at(-1)
					if (
						part.type === "tool_result" &&
						previous?.kind === "action" &&
						previous.owner === source.index &&
						previous.parts.some((call) => call.type === "tool_call" && call.id === part.id)
					)
						previous.parts.push(part)
					else pending.entries.push({ ...base, kind: "action", parts: [part] })
				}
				continue
			}
			if (!part) continue
			if (part.type === "text" && !part.text.trim()) {
				if (!pending) row.parts.push(part)
				continue
			}
			pending = null
			row.activityOnly = false
			row.parts.push(part)
		}
		if (pending && isRunning && source.index === activeIndex) pending.processing = true
		rows.push(row)
	}
	// Only the trailing activity is foreground work; earlier groups stop pulsing when prose resumes.
	if (pending && isRunning && activeIndex === null && sources.at(-1)?.message.role === "assistant")
		pending.processing = true
	return rows
}
