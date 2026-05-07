/**
 * Recover XML-format tool calls emitted by some local models that don't
 * use the OpenAI native tool-calls protocol. Format we accept:
 *
 *   <tool_call>
 *   <function=tool_name>
 *   { "arg": "value" }
 *   </function>
 *   </tool_call>
 *
 * Also tolerates the missing closing </function> tag and missing
 * </tool_call> tag (e.g. truncated streams). Extraction and strip use the
 * same grammar so anything matched by extract is also stripped from
 * user-visible text.
 */
export interface XmlToolCall {
	id: string
	name: string
	arguments: string
}

let counter = 0

const TOOL_CALL_RE = /<tool_call>\s*<function=([\w-]+)>([\s\S]*?)(?:<\/function>\s*)?(?:<\/tool_call>|$)/gi
const STRIP_RE = /<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi

export function extractXmlToolCalls(content: string): XmlToolCall[] {
	const results: XmlToolCall[] = []
	let match
	TOOL_CALL_RE.lastIndex = 0
	while ((match = TOOL_CALL_RE.exec(content)) !== null) {
		results.push({
			id: `xml-${Date.now()}-${counter++}`,
			name: match[1],
			arguments: match[2].trim(),
		})
	}
	return results
}

export function stripXmlToolCalls(content: string): string {
	return content.replace(STRIP_RE, "").trim()
}
