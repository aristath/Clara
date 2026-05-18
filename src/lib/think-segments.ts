export type Segment = { type: "text" | "think" | "tool"; text: string }

const TOOL_MARKER = /\[calling tools: ([^\]]+)\]/
const TOOL_TRACE_START = "<!-- clara-tool-trace:start -->"
const TOOL_TRACE_END = "<!-- clara-tool-trace:end -->"

/**
 * Split assistant content into a sequence of `text`, `think`, and `tool`
 * segments by parsing <think>…</think> tags and tool-trace markers.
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
		const toolTraceStart = rest.indexOf(TOOL_TRACE_START)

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
		if (toolTraceStart !== -1 && (earliest === -1 || toolTraceStart < earliest)) {
			earliest = toolTraceStart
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
			if (earliest === toolTraceStart) {
				const end = rest.indexOf(TOOL_TRACE_END, earliest + TOOL_TRACE_START.length)
				if (end === -1) {
					out.push({ type: "tool", text: rest.slice(earliest) })
					break
				}
				const endIndex = end + TOOL_TRACE_END.length
				out.push({ type: "tool", text: rest.slice(earliest, endIndex) })
				rest = rest.slice(endIndex)
			} else {
				const matched = toolMatch![0]
				out.push({ type: "tool", text: `Tool call: \`${toolMatch![1]}\`` })
				rest = rest.slice(earliest + matched.length)
			}
		}
	}
	return out
}
