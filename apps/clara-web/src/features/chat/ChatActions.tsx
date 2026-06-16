import {
	Archive,
	ArchiveRestore,
	Eraser,
	MessageSquarePlus,
	MoreVertical,
	Pencil,
	Settings2,
	Shrink,
	Trash2,
} from "lucide-react"
import { IconButton, Menu } from "@/ui"

export interface ChatActionsProps {
	hasActiveSession: boolean
	archived: boolean
	disabled: boolean
	onNewChat: () => void
	onRename: () => void
	onClear: () => void
	onCompact: () => void
	onOpenSettings: () => void
	onArchiveToggle: () => void
	onDelete: () => void
}

/** Floating cluster over the transcript: start a new chat, or manage this one. */
export function ChatActions({
	hasActiveSession,
	archived,
	disabled,
	onNewChat,
	onRename,
	onClear,
	onCompact,
	onOpenSettings,
	onArchiveToggle,
	onDelete,
}: ChatActionsProps) {
	return (
		<div className="chat-actions">
			<IconButton aria-label="New chat" variant="light" onClick={onNewChat}>
				<MessageSquarePlus size={18} />
			</IconButton>
			<Menu
				trigger={
					<IconButton aria-label="Chat options" variant="light" disabled={!hasActiveSession}>
						<MoreVertical size={18} />
					</IconButton>
				}
				items={[
					{ key: "settings", label: "Chat settings", icon: <Settings2 size={15} />, onClick: onOpenSettings },
					{ key: "rename", label: "Rename", icon: <Pencil size={15} />, onClick: onRename, disabled },
					{ key: "clear", label: "Clear messages", icon: <Eraser size={15} />, onClick: onClear, disabled },
					{ key: "compact", label: "Compact", icon: <Shrink size={15} />, onClick: onCompact, disabled },
					{
						key: "archive",
						label: archived ? "Unarchive" : "Archive",
						icon: archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
						onClick: onArchiveToggle,
						disabled,
					},
					{
						key: "delete",
						label: "Delete",
						icon: <Trash2 size={15} />,
						tone: "danger",
						onClick: onDelete,
						disabled,
					},
				]}
			/>
		</div>
	)
}
