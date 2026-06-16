import type { SessionRow as Session } from "@clara/shared"
import { Archive, ArchiveRestore, MoreVertical, Pencil, Trash2 } from "lucide-react"
import { IconButton, Menu, Text } from "@/ui"

export interface SessionRowProps {
	session: Session
	active: boolean
	archived: boolean
	disabled: boolean
	onSelect: () => void
	onRename: () => void
	onArchiveToggle: () => void
	onDelete: () => void
}

/** One row in the recents list: tap to open, overflow menu to manage. */
export function SessionRow({
	session,
	active,
	archived,
	disabled,
	onSelect,
	onRename,
	onArchiveToggle,
	onDelete,
}: SessionRowProps) {
	return (
		<div className={active ? "session-row active" : "session-row"}>
			<button type="button" className="session-row-main" onClick={onSelect} disabled={disabled}>
				<Text size="sm" weight={600} lineClamp={1}>
					{session.name}
				</Text>
				<Text size="xs" tone="dimmed" lineClamp={1}>
					{session.latest_message ?? "empty"}
				</Text>
			</button>
			<Menu
				trigger={
					<IconButton aria-label="Session actions" size="sm" variant="subtle">
						<MoreVertical size={16} />
					</IconButton>
				}
				items={[
					{ key: "rename", label: "Rename", icon: <Pencil size={15} />, onClick: onRename },
					{
						key: "archive",
						label: archived ? "Unarchive" : "Archive",
						icon: archived ? <ArchiveRestore size={15} /> : <Archive size={15} />,
						onClick: onArchiveToggle,
					},
					{ key: "delete", label: "Delete", icon: <Trash2 size={15} />, tone: "danger", onClick: onDelete },
				]}
			/>
		</div>
	)
}
