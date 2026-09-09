import type { ExternalContextPart, MessagePart } from "@clara/shared"

const ATTACHMENT_SOURCES = new Set([
	"web_upload",
	"android_share",
	"android_screen_recording",
	"android_voice_note",
	"android_meeting_recording",
])

function isExternalContext(part: MessagePart): part is ExternalContextPart {
	return part.type === "external_context"
}

export function ExternalContextParts({ parts }: { parts: MessagePart[] }) {
	const contexts = parts.filter(isExternalContext)
	if (contexts.length === 0) return null

	return (
		<div className="external-context-parts">
			{contexts.map((context, index) => (
				<details className="external-context-details" key={`${context.source}:${context.capturedAt}:${index}`}>
					<summary>{contextSummary(context)}</summary>
					<div className="external-context-meta">
						{context.packageName ? <span>{context.packageName}</span> : null}
						{context.uri ? <span>{context.uri}</span> : null}
						{context.mimeType ? (
							<span>
								{context.mimeType}
								{typeof context.sizeBytes === "number" ? ` · ${formatBytes(context.sizeBytes)}` : ""}
							</span>
						) : null}
					</div>
					{context.text ? <pre>{context.text}</pre> : <p>No readable context was provided.</p>}
				</details>
			))}
		</div>
	)
}

function contextSummary(context: ExternalContextPart): string {
	if (ATTACHMENT_SOURCES.has(context.source)) return `Attachment · ${context.label}`
	if (context.source === "android_assist") return `Screen context from ${context.label}`
	return `Context · ${context.label}`
}

function formatBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
	return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
}
