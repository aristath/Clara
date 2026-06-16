import { marked } from "marked"

marked.setOptions({ breaks: true })

export function renderMarkdown(text: string): string {
	return marked.parse(text) as string
}

export function toolSegmentSummary(text: string): string {
	const toolName = /Tool call:\s*`([^`]+)`/.exec(text)?.[1]?.trim()
	return toolName ? `Tool call: ${toolName}` : "Tool call"
}
