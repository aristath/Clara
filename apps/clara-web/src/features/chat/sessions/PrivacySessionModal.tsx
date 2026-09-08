import { errorMessage, type SessionRow } from "@clara/shared"
import { PasswordInput } from "@mantine/core"
import { useState, type FormEvent } from "react"
import { Button, Modal, Text } from "@/ui"

export interface PrivacySessionModalProps {
	session: SessionRow | null
	mode: "protect" | "unlock"
	busy: boolean
	onClose: () => void
	onSubmit: (password: string) => Promise<unknown>
}

export function PrivacySessionModal({ session, mode, busy, onClose, onSubmit }: PrivacySessionModalProps) {
	const [password, setPassword] = useState("")
	const [confirmation, setConfirmation] = useState("")
	const [submitError, setSubmitError] = useState("")
	const mismatch = mode === "protect" && confirmation.length > 0 && password !== confirmation

	async function handleSubmit(event: FormEvent) {
		event.preventDefault()
		if (!session || !password || mismatch || (mode === "protect" && password !== confirmation)) return
		setSubmitError("")
		try {
			await onSubmit(password)
			onClose()
		} catch (error) {
			setSubmitError(errorMessage(error))
		}
	}

	return (
		<Modal
			opened={Boolean(session)}
			onClose={onClose}
			title={mode === "protect" ? "Make chat private" : "Unlock private chat"}
		>
			<form onSubmit={handleSubmit} className="stack-sm">
				<Text size="sm" tone="dimmed">
					{mode === "protect"
						? "The chat name and messages will remain hidden in Clara until it is unlocked."
						: "Enter this chat’s password to show its name and messages."}
				</Text>
				<PasswordInput
					label="Password"
					value={password}
					onChange={(event) => setPassword(event.currentTarget.value)}
					autoFocus
				/>
				{mode === "protect" ? (
					<PasswordInput
						label="Confirm password"
						value={confirmation}
						onChange={(event) => setConfirmation(event.currentTarget.value)}
						error={mismatch ? "Passwords do not match" : undefined}
					/>
				) : null}
				{submitError ? (
					<Text size="sm" tone="danger">
						{submitError}
					</Text>
				) : null}
				<div className="modal-actions">
					<Button variant="subtle" onClick={onClose}>
						Cancel
					</Button>
					<Button
						type="submit"
						loading={busy}
						disabled={!password || mismatch || (mode === "protect" && password !== confirmation)}
					>
						{mode === "protect" ? "Make private" : "Unlock"}
					</Button>
				</div>
			</form>
		</Modal>
	)
}
