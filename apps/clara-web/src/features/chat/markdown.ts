import { marked } from "marked"

marked.setOptions({ breaks: true })

export function renderMarkdown(text: string): string {
	return marked.parse(text) as string
}

export function toolSegmentSummary(text: string): string {
	const match = /Tool (call|result):\s*`([^`]+)`/.exec(text)
	if (!match) return "Tool activity"
	return `Tool ${match[1]}: ${match[2].trim()}`
}
