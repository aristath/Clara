/**
 * Recover XML-format tool calls emitted by some local models that don't
 * use the OpenAI native tool-calls protocol. Two body dialects are accepted:
 *
 *   JSON body:
 *   <tool_call>
 *   <function=tool_name>
 *   { "arg": "value" }
 *   </function>
 *   </tool_call>
 *
 *   Parameter body (Hermes / Llama style):
 *   <tool_call>
 *   <function=tool_name>
 *   <parameter=arg>value</parameter>
 *   <parameter=tags>["a","b"]</parameter>
 *   </function>
 *   </tool_call>
 *
 * The parameter dialect is normalized to a JSON arguments string so both
 * shapes flow through the same downstream JSON.parse. Also tolerates the
 * missing closing </function>, </parameter>, and </tool_call> tags (e.g.
 * truncated streams). Extraction and strip use the same outer grammar so
 * anything matched by extract is also stripped from user-visible text.
 */
export interface XmlToolCall {
	id: string
	name: string
	arguments: string
}

let counter = 0

const TOOL_CALL_RE = /<tool_call>\s*<function=([\w.-]+)\s*>([\s\S]*?)(?:<\/function>\s*)?(?:<\/tool_call>|$)/gi
const STRIP_RE = /<tool_call>[\s\S]*?(?:<\/tool_call>|$)/gi
const PARAMETER_RE =
	/<parameter=([\w.-]+)\s*>([\s\S]*?)(?:<\/parameter>|(?=<parameter=)|(?=<\/function>)|(?=<\/tool_call>)|$)/gi

export function extractXmlToolCalls(content: string): XmlToolCall[] {
	const results: XmlToolCall[] = []
	let match
	TOOL_CALL_RE.lastIndex = 0
	while ((match = TOOL_CALL_RE.exec(content)) !== null) {
		const body = match[2].trim()
		const args = /<parameter=/i.test(body) ? parametersToJson(body) : body
		// Only surface a recovered call when its arguments are a valid JSON
		// object. A truncated or malformed body (e.g. a bare "{") would
		// otherwise be injected into the conversation and re-sent to the
		// backend, whose JSON parser then rejects the whole request. Dropping it
		// here keeps the failure clean instead of poisoning the next round.
		if (!isJsonObject(args)) continue
		results.push({
			id: `xml-${Date.now()}-${counter++}`,
			name: match[1],
			arguments: args,
		})
	}
	return results
}

function isJsonObject(text: string): boolean {
	try {
		const value: unknown = JSON.parse(text)
		return typeof value === "object" && value !== null && !Array.isArray(value)
	} catch {
		return false
	}
}

export function stripXmlToolCalls(content: string): string {
	return content.replace(STRIP_RE, "").trim()
}

/**
 * Convert a `<parameter=key>value</parameter>` body into a JSON arguments
 * string. Each value is coerced to a JSON value when it parses as one
 * (arrays, numbers, booleans, objects) and kept as a string otherwise, so a
 * `tags` array survives but a free-text description stays a string.
 */
function parametersToJson(body: string): string {
	const args: Record<string, unknown> = {}
	let match
	PARAMETER_RE.lastIndex = 0
	while ((match = PARAMETER_RE.exec(body)) !== null) {
		args[match[1]] = coerceParameterValue(match[2])
	}
	return JSON.stringify(args)
}

function coerceParameterValue(raw: string): unknown {
	const trimmed = raw.trim()
	if (trimmed === "") return ""
	try {
		return JSON.parse(trimmed)
	} catch {
		return trimmed
	}
}
