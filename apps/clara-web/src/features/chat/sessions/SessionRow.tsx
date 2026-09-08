import type { SessionRow as Session } from "@clara/shared"
import { Archive, ArchiveRestore, Lock, LockOpen, MoreVertical, Pencil, Shield, Trash2 } from "lucide-react"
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
	onMakePrivate: () => void
	onMakePublic: () => void
	onUnlock: () => void
	onLock: () => void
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
	onMakePrivate,
	onMakePublic,
	onUnlock,
	onLock,
}: SessionRowProps) {
	const privacyItems = !session.private
		? [{ key: "private", label: "Make private", icon: <Shield size={15} />, onClick: onMakePrivate }]
		: session.locked
			? [{ key: "unlock", label: "Unlock", icon: <LockOpen size={15} />, onClick: onUnlock }]
			: [
					{ key: "lock", label: "Lock", icon: <Lock size={15} />, onClick: onLock },
					{ key: "public", label: "Remove privacy", icon: <LockOpen size={15} />, onClick: onMakePublic },
				]
	return (
		<div className={active ? "session-row active" : "session-row"}>
			<button type="button" className="session-row-main" onClick={onSelect} disabled={disabled}>
				<Text size="sm" weight={600} lineClamp={1}>
					{session.name}
				</Text>
				<Text size="xs" tone="dimmed" lineClamp={1}>
					{session.locked ? "Locked" : (session.latest_message ?? "empty")}
				</Text>
			</button>
			<Menu
				trigger={
					<IconButton aria-label="Session actions" size="sm" variant="subtle">
						<MoreVertical size={16} />
					</IconButton>
				}
				items={[
					...privacyItems,
					{
						key: "rename",
						label: "Rename",
						icon: <Pencil size={15} />,
						onClick: onRename,
						disabled: session.locked,
					},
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
