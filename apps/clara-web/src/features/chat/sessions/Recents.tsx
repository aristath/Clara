import { errorMessage, type SessionRow as Session } from "@clara/shared"
import { notifications } from "@mantine/notifications"
import { MessageSquarePlus } from "lucide-react"
import { useState } from "react"
import { useNavigate } from "react-router"
import { Button, Text } from "@/ui"
import { useSessions } from "../session-context"
import { DeleteSessionModal } from "./DeleteSessionModal"
import { RenameSessionModal } from "./RenameSessionModal"
import { SessionRow } from "./SessionRow"
import { PrivacySessionModal } from "./PrivacySessionModal"

/**
 * The drawer's chat history. Lists active/archived sessions, opens one into the
 * Chat screen, starts new chats, and manages rename/archive/delete inline.
 */
export function Recents({ onAfterSelect }: { onAfterSelect: () => void }) {
	const store = useSessions()
	const navigate = useNavigate()
	const [renameTarget, setRenameTarget] = useState<Session | null>(null)
	const [deleteTarget, setDeleteTarget] = useState<Session | null>(null)
	const [privacyTarget, setPrivacyTarget] = useState<Session | null>(null)
	const [privacyMode, setPrivacyMode] = useState<"protect" | "unlock">("protect")

	function open(id: string) {
		const target = store.sessions.find((session) => session.id === id)
		if (target?.locked) {
			setPrivacyTarget(target)
			setPrivacyMode("unlock")
			return
		}
		store.selectSession(id)
		void navigate("/chat")
		onAfterSelect()
	}

	function openPrivacy(session: Session, mode: "protect" | "unlock") {
		setPrivacyTarget(session)
		setPrivacyMode(mode)
	}

	function reportPrivacyError(error: unknown) {
		notifications.show({ color: "red", title: "Chat privacy failed", message: errorMessage(error) })
	}

	function newChat() {
		void store.create()
		void navigate("/chat")
		onAfterSelect()
	}

	function submitRename(name: string) {
		if (!renameTarget) return
		void store.rename(renameTarget.id, name).then(() => setRenameTarget(null))
	}

	function confirmDelete() {
		if (!deleteTarget) return
		void store.remove(deleteTarget.id).then(() => setDeleteTarget(null))
	}

	return (
		<div className="recents">
			<div className="recents-head">
				<Text size="xs" tone="dimmed" weight={800} uppercase>
					Recents
				</Text>
				<div className="recents-scope">
					<Button
						size="xs"
						variant={store.archivedMode ? "subtle" : "light"}
						onClick={() => store.setScope("active")}
					>
						Active
					</Button>
					<Button
						size="xs"
						variant={store.archivedMode ? "light" : "subtle"}
						onClick={() => store.setScope("archived")}
					>
						Archived
					</Button>
				</div>
			</div>

			<div className="recents-list">
				{store.sessions.map((session) => (
					<SessionRow
						key={session.id}
						session={session}
						active={session.id === store.activeId}
						archived={store.archivedMode}
						disabled={store.isMutating}
						onSelect={() => open(session.id)}
						onRename={() => setRenameTarget(session)}
						onArchiveToggle={() => void store.setArchived(session.id, !store.archivedMode)}
						onDelete={() => setDeleteTarget(session)}
						onMakePrivate={() => openPrivacy(session, "protect")}
						onMakePublic={() => void store.makePublic(session.id).catch(reportPrivacyError)}
						onUnlock={() => openPrivacy(session, "unlock")}
						onLock={() => void store.lock(session.id).catch(reportPrivacyError)}
					/>
				))}
				{store.sessions.length === 0 ? (
					<Text size="sm" tone="dimmed">
						{store.archivedMode ? "No archived chats." : "No chats yet."}
					</Text>
				) : null}
			</div>

			<Button fullWidth variant="light" leftIcon={<MessageSquarePlus size={16} />} onClick={newChat}>
				New chat
			</Button>

			<RenameSessionModal
				key={renameTarget?.id ?? "rename-none"}
				session={renameTarget}
				busy={store.isMutating}
				onClose={() => setRenameTarget(null)}
				onSubmit={submitRename}
			/>
			<DeleteSessionModal
				session={deleteTarget}
				busy={store.isMutating}
				onClose={() => setDeleteTarget(null)}
				onConfirm={confirmDelete}
			/>
			<PrivacySessionModal
				key={`${privacyMode}:${privacyTarget?.id ?? "none"}`}
				session={privacyTarget}
				mode={privacyMode}
				busy={store.isMutating}
				onClose={() => setPrivacyTarget(null)}
				onSubmit={async (password) => {
					if (!privacyTarget) return
					if (privacyMode === "protect") {
						await store.markPrivate(privacyTarget.id, password)
					} else {
						await store.unlock(privacyTarget.id, password)
						store.selectSession(privacyTarget.id)
						void navigate("/chat")
						onAfterSelect()
					}
				}}
			/>
		</div>
	)
}
