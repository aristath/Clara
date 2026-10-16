import { normalizeContent, reasoningSegments, type AssistantTextEdit, type LocalChatMessage } from "@clara/shared"
import { Check } from "lucide-react"
import { useState } from "react"
import { Button, Textarea } from "@/ui"

/** Keep the original text as the conflict baseline while background transcript reads continue. */
export function AssistantMessageEditor({
	message,
	busy,
	onSave,
	onCancel,
}: {
	message: LocalChatMessage
	busy: boolean
	onSave: (edits: AssistantTextEdit[]) => void
	onCancel: () => void
}) {
	const [drafts, setDrafts] = useState(() =>
		normalizeContent(message.content).parts.flatMap((part, partIndex) =>
			part.type === "text"
				? [{ partIndex, expectedText: part.text, segments: reasoningSegments(part.text) }]
				: [],
		),
	)
	const edits = drafts.flatMap(({ partIndex, expectedText, segments }) => {
		const text = segments
			.map((segment) =>
				segment.type === "MESSAGE"
					? segment.body
					: `<think>${segment.body}${segment.unclosed ? "" : "</think>"}`,
			)
			.join("")
		return text === expectedText ? [] : [{ partIndex, expectedText, text }]
	})
	function save() {
		if (!busy && edits.length) onSave(edits)
	}
	let field = 0
	return (
		<div className="chat-message assistant editing">
			{drafts.map((draft, draftIndex) =>
				draft.segments.map((segment, segmentIndex) => (
					<Textarea
						key={`${draft.partIndex}:${segmentIndex}`}
						label={segment.type === "REASONING" ? "Thinking" : "Response"}
						aria-label={`Edit ${segment.type === "REASONING" ? "thinking" : "response"} ${++field}`}
						value={segment.body}
						disabled={busy}
						onChange={(body) =>
							setDrafts((current) =>
								current.map((item, index) =>
									index === draftIndex
										? {
												...item,
												segments: item.segments.map((value, i) =>
													i === segmentIndex ? { ...value, body } : value,
												),
											}
										: item,
								),
							)
						}
						onKeyDown={(event) => {
							if (event.key === "Escape" && !busy) onCancel()
							if (
								event.key === "Enter" &&
								(event.ctrlKey || event.metaKey) &&
								!event.nativeEvent.isComposing
							) {
								event.preventDefault()
								save()
							}
						}}
						autosize
						minRows={3}
						maxRows={20}
					/>
				)),
			)}
			<div className="chat-message-edit-actions">
				<Button size="xs" disabled={busy || !edits.length} leftIcon={<Check size={14} />} onClick={save}>
					Save correction
				</Button>
				<Button size="xs" disabled={busy} variant="subtle" onClick={onCancel}>
					Cancel
				</Button>
			</div>
		</div>
	)
}
