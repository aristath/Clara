export const TOOL_TRACE_START = "<!-- clara-tool-trace:start -->"
export const TOOL_TRACE_END = "<!-- clara-tool-trace:end -->"

const LEGACY_TOOL_MARKER_RE = /\n?\[calling tools:[^\]]+\]\n?/g
const TOOL_TRACE_BLOCK_RE = /\n?<!-- clara-tool-trace:start -->[\s\S]*?<!-- clara-tool-trace:end -->\n?/g
const HIDDEN_TOKEN_STREAM_TOOLS = new Set(["avatar_list_expressions"])

export function shouldShowToolStreamTrace(name: string): boolean {
	return !HIDDEN_TOKEN_STREAM_TOOLS.has(name)
}

export function formatToolCallTrace(name: string, args: unknown): string {
	return `\n${TOOL_TRACE_START}\nTool call: \`${name}\`\n\n${markdownFence("json", stringifyForTrace(args))}\n${TOOL_TRACE_END}\n`
}

export function formatToolResultTrace(name: string, result: string): string {
	return `\n${TOOL_TRACE_START}\nTool result: \`${name}\`\n\n${markdownFence("text", result)}\n${TOOL_TRACE_END}\n`
}

export function stripToolTraceBlocks(text: string): string {
	return text
		.replace(TOOL_TRACE_BLOCK_RE, "\n")
		.replace(LEGACY_TOOL_MARKER_RE, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
}

function stringifyForTrace(value: unknown): string {
	try {
		const json = JSON.stringify(value, null, 2)
		return json === undefined ? "undefined" : json
	} catch {
		return String(value)
	}
}

function markdownFence(language: string, content: string): string {
	const fence = "`".repeat(Math.max(3, longestBacktickRun(content) + 1))
	const separator = content.endsWith("\n") ? "" : "\n"
	return `${fence}${language}\n${content}${separator}${fence}`
}

function longestBacktickRun(content: string): number {
	let longest = 0
	let current = 0
	for (const char of content) {
		if (char === "`") {
			current += 1
			longest = Math.max(longest, current)
		} else {
			current = 0
		}
	}
	return longest
}
