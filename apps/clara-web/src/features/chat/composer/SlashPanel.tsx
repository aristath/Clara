import type { SessionRow } from "@clara/shared"
import { X } from "lucide-react"
import { IconButton, Text } from "@/ui"
import type { CommandPanelMode, SlashItem } from "./slash-types"

export interface SlashPanelProps {
	mode: CommandPanelMode
	items: SlashItem[]
	sessions: SessionRow[]
	activeSessionId: string | null
	models: string[]
	defaultModel: string
	onClose: () => void
	onFill: (item: SlashItem) => void
	onSelectSession: (id: string) => void
	onSelectModel: (model: string) => void
}

function PanelHeader({ title, onClose }: { title: string; onClose: () => void }) {
	return (
		<div className="slash-panel-head">
			<Text size="xs" uppercase weight={800} tone="dimmed">
				{title}
			</Text>
			<IconButton aria-label="Close commands" size="sm" variant="subtle" onClick={onClose}>
				<X size={14} />
			</IconButton>
		</div>
	)
}

/** Inline command panel for /help, /sessions and /model. */
export function SlashPanel({
	mode,
	items,
	sessions,
	activeSessionId,
	models,
	defaultModel,
	onClose,
	onFill,
	onSelectSession,
	onSelectModel,
}: SlashPanelProps) {
	if (mode === "sessions") {
		return (
			<div className="slash-panel">
				<PanelHeader title="Chats" onClose={onClose} />
				{sessions.map((session) => (
					<button
						key={session.id}
						className={session.id === activeSessionId ? "slash-row selected" : "slash-row"}
						type="button"
						onClick={() => onSelectSession(session.id)}
					>
						<Text size="sm" weight={700} lineClamp={1}>
							{session.name}
						</Text>
						<Text size="xs" tone="dimmed" lineClamp={1}>
							{session.latest_message ?? "empty"}
						</Text>
					</button>
				))}
			</div>
		)
	}

	if (mode === "models") {
		return (
			<div className="slash-panel">
				<PanelHeader title="Models" onClose={onClose} />
				{models.length === 0 ? (
					<Text tone="dimmed" size="sm">
						No models reported by the configured endpoint.
					</Text>
				) : null}
				{models.map((model) => (
					<button
						key={model}
						className={model === defaultModel ? "slash-row selected" : "slash-row"}
						type="button"
						onClick={() => onSelectModel(model)}
					>
						<Text size="sm" weight={700} lineClamp={1}>
							{model}
						</Text>
						<Text size="xs" tone="dimmed">
							{model === defaultModel ? "active" : "available"}
						</Text>
					</button>
				))}
			</div>
		)
	}

	return (
		<div className="slash-panel">
			<PanelHeader title="Slash commands" onClose={onClose} />
			{items.map((item) => (
				<button
					key={`${item.kind}-${item.name}`}
					className="slash-row"
					type="button"
					onClick={() => onFill(item)}
				>
					<Text size="sm" weight={700} className="mono-value" lineClamp={1}>
						{item.usage}
					</Text>
					<Text size="xs" tone="dimmed" lineClamp={1}>
						{item.description}
					</Text>
				</button>
			))}
		</div>
	)
}
