import { SfxPart, sfxSource } from "./SfxPart"
import { shortcodeLabel, shortcodeReceipt, type MessagePart, type ToolCallPart } from "@clara/shared"

/** One compact receipt; backend records remain available only when expanded. */
export function ShortcodePart({ call, parts }: { call: ToolCallPart; parts: MessagePart[] }) {
	const results = parts.filter((part) => part.type === "tool_result")
	const own = results.filter((result) => shortcodeReceipt(result, parts)?.callId === call.id)
	const final = own.findLast((result) => shortcodeReceipt(result, parts)?.status !== "pending") ?? own.at(-1)
	const receipt = final
		? shortcodeReceipt(final, parts)!
		: { name: call.shortcode!.name, callId: call.id, status: "pending" as const }
	const details = JSON.stringify(
		{
			expression: call.shortcode!.raw,
			recovery: call.shortcode!.notes,
			backend: call.name,
			arguments: call.args,
			receipts: own,
		},
		null,
		2,
	)
	const source = sfxSource(call)
	if (source)
		return (
			<SfxPart
				source={source}
				receipt={shortcodeLabel(receipt, final?.result)}
				details={details}
				pending={receipt.status === "pending"}
			/>
		)
	return (
		<details className={`tool-details shortcode-details${receipt.status === "failed" ? " error" : ""}`}>
			<summary>{shortcodeLabel(receipt, final?.result)}</summary>
			<pre className="structured-tool-code">
				<code>{details}</code>
			</pre>
		</details>
	)
}
