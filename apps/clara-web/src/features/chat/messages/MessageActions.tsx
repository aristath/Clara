import type { KeyboardEvent, MouseEvent } from "react"
import { Button } from "@/ui"

// Message selection must not consume links, disclosures, playback, or text selection.
export function messageSelection(onSelect?: () => void) {
	const interactive =
		"a,button,input,textarea,select,summary,audio,video,[role=button],[role=link],[contenteditable=true]"
	return {
		role: onSelect ? "button" : undefined,
		tabIndex: onSelect ? 0 : undefined,
		onClick: (event: MouseEvent<HTMLElement>) => {
			if (!onSelect) return
			event.stopPropagation()
			const control = (event.target as Element).closest(interactive)
			if ((control && control !== event.currentTarget) || window.getSelection()?.toString()) return
			onSelect()
		},
		onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
			if (event.target !== event.currentTarget || !onSelect) return
			if (event.key === "Enter" || event.key === " ") {
				event.preventDefault()
				event.stopPropagation()
				onSelect()
			}
		},
	}
}

export function MessageActions({
	assistant,
	editable,
	resendable,
	busy,
	onEdit,
	onResend,
	onRevert,
	onCancel,
}: {
	assistant: boolean
	editable: boolean
	resendable: boolean
	busy: boolean
	onEdit: () => void
	onResend: () => void
	onRevert: () => void
	onCancel: () => void
}) {
	return (
		<div className="chat-message-edit-actions" role="group" aria-label="Message actions">
			<Button
				size="xs"
				variant="subtle"
				disabled={busy || !editable}
				aria-label={assistant ? "Edit response and thinking" : "Edit and resend"}
				onClick={onEdit}
			>
				Edit
			</Button>
			<Button size="xs" variant="subtle" disabled={busy || !resendable} onClick={onResend}>
				Resend
			</Button>
			<Button size="xs" variant="subtle" disabled={busy} onClick={onRevert}>
				Revert
			</Button>
			<Button size="xs" variant="subtle" disabled={busy} onClick={onCancel}>
				Cancel
			</Button>
		</div>
	)
}
