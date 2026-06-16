import type { ReactionType } from "@clara/shared"
import { Heart, ThumbsDown, ThumbsUp } from "lucide-react"
import { IconButton } from "@/ui"

const ICONS = { heart: Heart, thumbs_up: ThumbsUp, thumbs_down: ThumbsDown } as const

function ReactionButton({
	type,
	active,
	onClick,
}: {
	type: ReactionType
	active: boolean
	onClick: (type: ReactionType) => void
}) {
	const Icon = ICONS[type]
	const label = type.replace("_", " ")
	return (
		<IconButton
			aria-label={label}
			size="sm"
			variant={active ? "light" : "subtle"}
			tone={active ? "default" : "default"}
			onClick={() => onClick(type)}
		>
			<Icon size={15} />
		</IconButton>
	)
}

/** Heart / thumbs-up / thumbs-down reactions shown under a finished assistant reply. */
export function ReactionRow({ reaction, onReact }: { reaction?: ReactionType; onReact: (type: ReactionType) => void }) {
	return (
		<div className="reaction-row">
			<ReactionButton type="heart" active={reaction === "heart"} onClick={onReact} />
			<ReactionButton type="thumbs_up" active={reaction === "thumbs_up"} onClick={onReact} />
			<ReactionButton type="thumbs_down" active={reaction === "thumbs_down"} onClick={onReact} />
		</div>
	)
}
