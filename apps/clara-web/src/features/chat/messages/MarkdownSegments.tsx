import { parseSegments } from "@clara/shared"
import { useMemo } from "react"
import { renderMarkdown } from "../markdown"

/**
 * Renders assistant text split into Markdown prose and collapsible reasoning. Thinking opens while streaming so progress is visible.
 */
export function MarkdownSegments({
	text,
	streaming,
	joinBefore = false,
	joinAfter = false,
}: {
	text: string
	streaming: boolean
	joinBefore?: boolean
	joinAfter?: boolean
}) {
	const segments = useMemo(() => parseSegments(text), [text])
	return (
		<div
			className={`markdown-content${joinBefore || joinAfter ? " sfx-flow" : ""}${joinBefore ? " sfx-join-before" : ""}${joinAfter ? " sfx-join-after" : ""}`}
		>
			{segments.map((segment, index) => {
				// The gap between adjacent reasoning markers is an empty text segment;
				// rendering it as a block <div> would break the prose flow.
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
				return <div key={index} className="text" dangerouslySetInnerHTML={{ __html: html }} />
			})}
		</div>
	)
}
