import { Drawer } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's Drawer: a panel that slides in from an edge over a
 * scrim. Used for the navigation drawer and bottom action sheets.
 */

export type SheetPosition = "left" | "right" | "bottom"

export interface SheetProps {
	opened: boolean
	onClose: () => void
	children: ReactNode
	position?: SheetPosition
	title?: ReactNode
	size?: string | number
	withCloseButton?: boolean
	padding?: string | number
	className?: string
}

export function Sheet({
	opened,
	onClose,
	children,
	position = "left",
	title,
	size,
	withCloseButton = false,
	padding = 0,
	className,
}: SheetProps) {
	return (
		<Drawer
			opened={opened}
			onClose={onClose}
			position={position}
			title={title}
			size={size}
			withCloseButton={withCloseButton}
			padding={padding}
			className={className}
		>
			{children}
		</Drawer>
	)
}
