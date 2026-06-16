import type { SessionRow } from "@clara/shared"
import { Trash2 } from "lucide-react"
import { Button, Modal, Text } from "@/ui"

export interface DeleteSessionModalProps {
	session: SessionRow | null
	busy: boolean
	onClose: () => void
	onConfirm: () => void
}

/** Confirmation modal for deleting a session and its messages. */
export function DeleteSessionModal({ session, busy, onClose, onConfirm }: DeleteSessionModalProps) {
	return (
		<Modal opened={Boolean(session)} onClose={onClose} title="Delete chat">
			<div className="stack-sm">
				<Text size="sm">
					Delete <strong>{session?.name}</strong>? This removes the chat and its messages.
				</Text>
				<div className="modal-actions">
					<Button variant="subtle" onClick={onClose}>
						Cancel
					</Button>
					<Button tone="danger" leftIcon={<Trash2 size={15} />} loading={busy} onClick={onConfirm}>
						Delete
					</Button>
				</div>
			</div>
		</Modal>
	)
}
