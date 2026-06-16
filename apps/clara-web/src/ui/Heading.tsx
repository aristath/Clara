import { Title } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's Title. `level` maps to the semantic heading element
 * (h1–h4) so callers express importance, not Mantine's `order`.
 */

export type HeadingLevel = 1 | 2 | 3 | 4

export interface HeadingProps {
	children: ReactNode
	level?: HeadingLevel
	className?: string
}

export function Heading({ children, level = 2, className }: HeadingProps) {
	return (
		<Title order={level} className={className}>
			{children}
		</Title>
	)
}
