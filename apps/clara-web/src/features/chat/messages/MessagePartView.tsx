import { shortcodeLabel, shortcodeReceipt, type MessagePart, type ToolResultPart } from "@clara/shared"
import { ShortcodePart } from "./ShortcodePart"
import { StructuredToolParts, toolCallStatus } from "./StructuredToolParts"
import { ExternalContextParts } from "./ExternalContextParts"
import { MessageAudio } from "./MessageAudio"
import { MessageVideo } from "./MessageVideo"
import { MessageImages } from "./MessageImages"
import { SfxPart, sfxSource } from "./SfxPart"

/** The same interactive controls are used in prose and in expanded activity lists. */
export function MessagePartView({
	part,
	parts,
	streaming,
}: {
	part: MessagePart
	parts: MessagePart[]
	streaming: boolean
}) {
	if (part.type === "tool_call" && part.shortcode) return <ShortcodePart call={part} parts={parts} />
	if (part.type === "tool_result") {
		const receipt = shortcodeReceipt(part, parts)
		if (receipt)
			return parts.some((call) => call.type === "tool_call" && call.id === receipt.callId) ? null : (
				<StructuredToolParts parts={[part]} label={shortcodeLabel(receipt, part.result)} />
			)
	}
	if (part.type === "tool_call" || part.type === "tool_result") {
		const results = new Map(
			parts
				.filter((value): value is ToolResultPart => value.type === "tool_result")
				.map((value) => [value.id, value]),
		)
		const status = part.type === "tool_call" ? toolCallStatus(part, results, streaming) : undefined
		if (part.type === "tool_call") {
			const source = sfxSource(part)
			if (source)
				return (
					<SfxPart
						source={source}
						receipt={`play_sfx · ${status}`}
						pending={status !== "completed" && status !== "failed" && status !== "cancelled"}
					/>
				)
		}
		return <StructuredToolParts parts={[part]} status={status} />
	}
	if (part.type === "external_context") return <ExternalContextParts parts={[part]} />
	if (part.type === "audio") return <MessageAudio part={part} />
	if (part.type === "video") return <MessageVideo part={part} />
	return part.type === "image" ? <MessageImages images={[part]} /> : null
}
