import { messageSelection } from "./MessageActions"
import parseHtml from "html-react-parser"
import type { ReactNode } from "react"
import type { ToolResultPart } from "@clara/shared"
import { renderMarkdown } from "../markdown"
import { MessagePartView } from "./MessagePartView"
import { toolCallStatus } from "./StructuredToolParts"
import type { ActivityGroup as Group } from "./activity-groups"

export function ActivityGroup({
	group,
	renderMessageActions,
	onSelectMessage,
	canSelectMessage,
}: {
	onSelectMessage?: (owner: number) => void
	canSelectMessage?: (owner: number) => boolean
	group: Group
	renderMessageActions: (owner: number) => ReactNode
}) {
	const lastEntries = new Map(group.entries.map((entry, index) => [entry.owner, index]))
	const contexts = new Map(group.entries.map((entry) => [entry.owner, entry.context]))
	const parts = [...contexts.values()].flat()
	const results = new Map(
		parts.filter((part): part is ToolResultPart => part.type === "tool_result").map((part) => [part.id, part]),
	)
	const calls = group.entries.flatMap((entry) =>
		entry.kind === "action" ? entry.parts.filter((part) => part.type === "tool_call") : [],
	)
	const pending = calls.findLast((call) => {
		const status = toolCallStatus(call, results, group.processing)
		return status === "running" || status === "background pending"
	})
	const processing = group.processing || Boolean(pending)
	const steps = group.entries.flatMap((entry) =>
		entry.kind === "thinking"
			? ["Thinking"]
			: entry.parts.flatMap((part) =>
					part.type === "tool_call" ? [part.shortcode ? `<${part.shortcode.name}>` : part.name] : [],
				),
	)
	const label =
		steps.filter((step, index) => step !== "Thinking" || steps[index - 1] !== "Thinking").join(" • ") ||
		(group.entries.find((entry) => entry.kind === "action")?.parts[0]?.name ?? "Thinking")
	return (
		<details className="activity-group" aria-busy={processing} data-processing={processing}>
			<summary>
				<span className="activity-label" aria-live="polite">
					{label}
					{processing ? "…" : ""}
				</span>
			</summary>
			<ul className="activity-steps">
				{group.entries.map((entry, index) => (
					<li
						key={entry.key}
						{...messageSelection(
							canSelectMessage?.(entry.owner) ? () => onSelectMessage?.(entry.owner) : undefined,
						)}
					>
						{entry.kind === "thinking" ? (
							<>
								<span className="activity-step-label">Thinking</span>
								<div className="think">{parseHtml(renderMarkdown(entry.text))}</div>
							</>
						) : (
							<div className="activity-tools">
								{entry.parts.map((part) => (
									<MessagePartView
										key={`${part.type}:${part.id}`}
										part={part}
										parts={parts}
										streaming={group.processing}
									/>
								))}
							</div>
						)}
						{lastEntries.get(entry.owner) === index ? renderMessageActions(entry.owner) : null}
					</li>
				))}
			</ul>
		</details>
	)
}
