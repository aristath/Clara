import type { SessionRow } from "@clara/shared"
import { useState, type FormEvent } from "react"
import { Button, Modal, TextInput } from "@/ui"

export interface RenameSessionModalProps {
	session: SessionRow | null
	busy: boolean
	onClose: () => void
	onSubmit: (name: string) => void
}

/**
 * Modal for renaming a session. The caller remounts it with `key={session.id}`
 * so the draft re-seeds from the target's current name each time it opens.
 */
export function RenameSessionModal({ session, busy, onClose, onSubmit }: RenameSessionModalProps) {
	const [value, setValue] = useState(() => session?.name ?? "")

	function handleSubmit(event: FormEvent) {
		event.preventDefault()
		const name = value.trim()
		if (!name || !session) return
		if (name === session.name) {
			onClose()
			return
		}
		onSubmit(name)
	}

	return (
		<Modal opened={Boolean(session)} onClose={onClose} title="Rename chat">
			<form onSubmit={handleSubmit} className="stack-sm">
				<TextInput aria-label="Chat name" value={value} onChange={setValue} autoFocus />
				<div className="modal-actions">
					<Button variant="subtle" onClick={onClose}>
						Cancel
					</Button>
					<Button type="submit" loading={busy} disabled={!value.trim()}>
						Save
					</Button>
				</div>
			</form>
		</Modal>
	)
}
