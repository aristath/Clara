import type { ExternalContextPart, MessagePart } from "@clara/shared"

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
					<summary>Screen context from {context.label}</summary>
					<div className="external-context-meta">
						{context.packageName ? <span>{context.packageName}</span> : null}
						{context.uri ? <span>{context.uri}</span> : null}
					</div>
					{context.text ? <pre>{context.text}</pre> : <p>No readable screen text was provided.</p>}
				</details>
			))}
		</div>
	)
}
