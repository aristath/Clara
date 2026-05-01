export type Segment = { type: "text" | "think" | "tool"; text: string }

const TOOL_MARKER = /\[calling tools: ([^\]]+)\]/

/**
 * Split assistant content into a sequence of `text`, `think`, and `tool`
 * segments by parsing <think>…</think> tags and `[calling tools: …]` markers.
 * An unclosed <think> at the end is treated as still streaming and emitted
 * as a single trailing think segment.
 */
export function parseSegments(raw: string): Segment[] {
	const out: Segment[] = []
	let rest = raw
	while (rest.length > 0) {
		const thinkStart = rest.indexOf("<think>")
		const toolMatch = rest.match(TOOL_MARKER)
		const toolStart = toolMatch?.index ?? -1

		let earliest = -1
		let kind: "think" | "tool" | null = null
		if (thinkStart !== -1) {
			earliest = thinkStart
			kind = "think"
		}
		if (toolStart !== -1 && (earliest === -1 || toolStart < earliest)) {
			earliest = toolStart
			kind = "tool"
		}

		if (earliest === -1) {
			out.push({ type: "text", text: rest })
			break
		}

		if (earliest > 0) out.push({ type: "text", text: rest.slice(0, earliest) })

		if (kind === "think") {
			rest = rest.slice(earliest + 7)
			const end = rest.indexOf("</think>")
			if (end === -1) {
				out.push({ type: "think", text: rest })
				break
			}
			out.push({ type: "think", text: rest.slice(0, end) })
			rest = rest.slice(end + 8)
		} else {
			const matched = toolMatch![0]
			out.push({ type: "tool", text: toolMatch![1] })
			rest = rest.slice(earliest + matched.length)
		}
	}
	return out
}
