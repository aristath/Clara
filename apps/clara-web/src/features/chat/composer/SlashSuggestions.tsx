import { Text } from "@/ui"
import type { SlashItem } from "./slash-types"

/** Type-ahead list shown while the draft starts with "/". */
export function SlashSuggestions({ items, onFill }: { items: SlashItem[]; onFill: (item: SlashItem) => void }) {
	if (items.length === 0) return null
	return (
		<div className="slash-suggestions">
			{items.map((item) => (
				<button
					key={`${item.kind}-${item.name}`}
					type="button"
					className="slash-row"
					onClick={() => onFill(item)}
				>
					<Text size="sm" weight={700} lineClamp={1} className="mono-value">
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
