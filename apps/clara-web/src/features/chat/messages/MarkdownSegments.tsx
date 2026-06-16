import { parseSegments } from "@clara/shared"
import { useMemo } from "react"
import { renderMarkdown, toolSegmentSummary } from "../markdown"

/**
 * Renders assistant text split into prose / collapsible "thinking" / collapsible
 * "tool call" segments. Thinking opens while streaming so progress is visible.
 */
export function MarkdownSegments({ text, streaming }: { text: string; streaming: boolean }) {
	const segments = useMemo(() => parseSegments(text), [text])
	return (
		<div className="markdown-content">
			{segments.map((segment, index) => {
				// The gap between adjacent tool/think markers is an empty text segment;
				// rendering it as a block <div> would break the inline flow of tool chips.
				if (segment.type === "text" && !segment.text.trim()) return null
				const html = renderMarkdown(segment.text)
				if (segment.type === "think") {
					return (
						<details key={index} open={streaming}>
							<summary>Thinking</summary>
							<div className="think" dangerouslySetInnerHTML={{ __html: html }} />
						</details>
					)
				}
				if (segment.type === "tool") {
					return (
						<details key={index} className="tool-details">
							<summary>{toolSegmentSummary(segment.text)}</summary>
							<div className="tool" dangerouslySetInnerHTML={{ __html: html }} />
						</details>
					)
				}
				return <div key={index} className="text" dangerouslySetInnerHTML={{ __html: html }} />
			})}
		</div>
	)
}
