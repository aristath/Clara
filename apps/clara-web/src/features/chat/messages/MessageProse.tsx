import { clientId, reasoningSegments, type MessagePart } from "@clara/shared"
import parseHtml, { Element, domToReact } from "html-react-parser"
import { Fragment, useState, type ReactElement } from "react"
import { ChatMediaPreview, chatMediaId } from "./ChatMediaPreview"
import { renderMarkdown } from "../markdown"
import type { ActivityGroup, ProsePart } from "./activity-groups"

/** Parse the authored prose once; canonical parts become React children within its paragraphs. */
export function MessageProse({
	parts,
	streaming,
	renderPart,
	renderActivity,
}: {
	parts: ProsePart[]
	streaming: boolean
	renderPart: (part: MessagePart, index: number) => ReactElement | null
	renderActivity?: (group: ActivityGroup) => ReactElement
}) {
	const [prefix] = useState(() => clientId("prose"))
	const slots = new Map<string, ReactElement>()
	function slot(element: ReactElement, key: string, inline: boolean) {
		const id = `${prefix}-${slots.size}`
		slots.set(id, <Fragment key={key}>{element}</Fragment>)
		const tag = inline ? "span" : "div"
		const marker = `<${tag} data-clara-part="${id}"></${tag}>`
		return inline ? marker : `\n\n${marker}\n\n`
	}
	const source = parts
		.map((part, index) => {
			if (part.type === "activity_group")
				return renderActivity ? slot(renderActivity(part.group), part.group.key, false) : ""
			if (part.type === "text") {
				if (part.source === "speech" && part.transcriptions && part.transcriptions.length > 1) {
					const alternatives = part.text.startsWith("Alternative microphone transcriptions")
					return (
						(alternatives ? "" : part.text) +
						slot(
							<details>
								<summary>{alternatives ? "Microphone alternatives" : "Microphone transcripts"}</summary>
								{part.transcriptions.map((record) => (
									<p key={record.deviceId}>
										<strong>{record.label}: </strong>
										{record.error
											? `Unavailable: ${record.error}`
											: record.text || "No speech recognized"}
									</p>
								))}
							</details>,
							`microphones:${index}`,
							false,
						)
					)
				}
				return part.text
			}
			const element = renderPart(part, index)
			if (!element) return ""
			const inline = part.type === "tool_call" || part.type === "tool_result"
			const key = "id" in part ? `${part.type}:${part.id}` : `part:${index}`
			return slot(element, key, inline)
		})
		.join("")
	function render(text: string) {
		return parseHtml(renderMarkdown(text), {
			replace(node) {
				if (!(node instanceof Element)) return
				const existing = slots.get(node.attribs["data-clara-part"])
				if (existing) return existing
				// Unwrap a linked image so its enclosing anchor cannot navigate away.
				const image =
					node.name === "img"
						? node
						: node.name === "a" &&
							  node.children.length === 1 &&
							  node.children[0] instanceof Element &&
							  node.children[0].name === "img"
							? node.children[0]
							: null
				const id = image?.attribs.src ? chatMediaId(image.attribs.src) : null
				if (id && image)
					return (
						<ChatMediaPreview assetId={id} filename={image.attribs.alt || "image"}>
							{domToReact([image])}
						</ChatMediaPreview>
					)
			},
		})
	}
	const prose = reasoningSegments(source)
		.map((segment, index) => {
			if (segment.type === "MESSAGE") return segment.body
			return slot(
				<details open={streaming}>
					<summary>Thinking</summary>
					<div className="think">{render(segment.body)}</div>
				</details>,
				`think:${index}`,
				false,
			)
		})
		.join("")
	return <>{render(prose)}</>
}
