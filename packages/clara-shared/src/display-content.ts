import {
	normalizeContent,
	type MessageContent,
	type MessagePart,
	type ToolCallPart,
	type ToolResultPart,
} from "./types.ts"
import { TOOL_TRACE_START, TOOL_TRACE_END } from "./tool-trace.ts"

type ToolPart = ToolCallPart | ToolResultPart

/** Read-only adapter for historical prose containing tool traces alongside canonical parts. */
export function normalizeDisplayContent(value: unknown): MessageContent {
	const content = normalizeContent(value)
	const available = content.parts.flatMap((part, index) =>
		part.type === "tool_call" || part.type === "tool_result" ? [{ part, index }] : [],
	)
	const matched = new Set<number>()
	const textParts = new Map<number, MessagePart[]>()
	let legacyId = 0
	for (const [index, part] of content.parts.entries()) {
		if (part.type !== "text") continue
		const parts: MessagePart[] = []
		let cursor = 0
		const pattern =
			/<think>[\s\S]*?(?:<\/think>|$)|<!-- clara-tool-trace:start -->[\s\S]*?<!-- clara-tool-trace:end -->|\[calling tools: ([^\]]+)\]/g
		for (const match of part.text.matchAll(pattern)) {
			// Preserve the whole reasoning block for MarkdownSegments, including an
			// unfinished streaming block. Splitting it would expose its trailing text.
			if (match[0].startsWith("<think>")) continue
			const before = part.text.slice(cursor, match.index)
			if (before) parts.push({ type: "text", text: before })
			const decoded = decodeTrace(match[0], `legacy-display-${legacyId++}`, match[1])
			if (!decoded) parts.push({ type: "text", text: match[0] })
			else {
				const candidates = available.filter(
					({ part, index }) =>
						!matched.has(index) && part.type === decoded.type && part.name === decoded.name,
				)
				const exact = candidates.find(({ part }) => detail(part) === detail(decoded))
				// Only payload-free legacy markers may borrow metadata by name. A
				// complete trace with a different payload is a distinct historical event.
				const canonical = exact ?? (match[1] && candidates.length === 1 ? candidates[0] : undefined)
				if (canonical) matched.add(canonical.index)
				parts.push(canonical?.part ?? decoded)
			}
			cursor = match.index + match[0].length
		}
		if (!cursor) continue
		if (cursor < part.text.length) parts.push({ type: "text", text: part.text.slice(cursor) })
		textParts.set(index, parts)
	}
	if (!textParts.size) return content
	return normalizeContent({
		parts: content.parts.flatMap((part, index) => (matched.has(index) ? [] : (textParts.get(index) ?? [part]))),
	})
}

function detail(part: ToolPart): string {
	if (part.type === "tool_result") return part.result.trim()
	try {
		return JSON.stringify(
			typeof part.args === "string" ? JSON.parse(part.args) : part.args,
			(_key, value: unknown) =>
				value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
					: value,
		)
	} catch {
		return String(part.args).trim()
	}
}

function decodeTrace(raw: string, id: string, legacyName?: string): ToolPart | null {
	if (legacyName) return { type: "tool_call", id, name: legacyName.trim(), args: {} }
	const body = raw.slice(TOOL_TRACE_START.length, -TOOL_TRACE_END.length).trim()
	const header = /^Tool (call|result):\s*`([^`]+)`\s*\n/.exec(body)
	if (!header) return null
	const fenced = /^(`{3,})(?:json|text)\n([\s\S]*)\n\1$/.exec(body.slice(header[0].length).trim())
	if (!fenced) return null
	if (header[1] === "result") return { type: "tool_result", id, name: header[2], result: fenced[2] }
	let args: unknown = fenced[2]
	try {
		args = JSON.parse(fenced[2])
	} catch {
		/* Retain malformed historical arguments for inspection. */
	}
	return { type: "tool_call", id, name: header[2], args }
}
