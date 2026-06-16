import { Modal as MantineModal } from "@mantine/core"
import type { ReactNode } from "react"

/** Proxy over Mantine's Modal: a centered dialog over a scrim. */

export interface ModalProps {
	opened: boolean
	onClose: () => void
	title?: ReactNode
	children: ReactNode
}

export function Modal({ opened, onClose, title, children }: ModalProps) {
	return (
		<MantineModal opened={opened} onClose={onClose} title={title} centered>
			{children}
		</MantineModal>
	)
}
