export type Segment = { type: "text" | "think"; text: string }

/**
 * Split assistant content into a sequence of `text` and `think` segments
 * by parsing <think>…</think> tags. An unclosed <think> at the end is
 * treated as still streaming and emitted as a single trailing think
 * segment.
 */
export function parseSegments(raw: string): Segment[] {
	const out: Segment[] = []
	let rest = raw
	while (rest.length > 0) {
		const start = rest.indexOf("<think>")
		if (start === -1) {
			out.push({ type: "text", text: rest })
			break
		}
		if (start > 0) out.push({ type: "text", text: rest.slice(0, start) })
		rest = rest.slice(start + 7)
		const end = rest.indexOf("</think>")
		if (end === -1) {
			out.push({ type: "think", text: rest })
			break
		}
		out.push({ type: "think", text: rest.slice(0, end) })
		rest = rest.slice(end + 8)
	}
	return out
}
