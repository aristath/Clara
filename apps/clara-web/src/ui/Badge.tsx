import { Badge as MantineBadge } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's Badge. `tone` is our semantic vocabulary; the colour
 * mapping is the only thing that changes if the underlying library does.
 */

export type BadgeTone = "neutral" | "active" | "running" | "warning" | "danger"
export type BadgeVariant = "light" | "outline"

export interface BadgeProps {
	children: ReactNode
	tone?: BadgeTone
	variant?: BadgeVariant
	className?: string
}

const TONE_COLOR: Record<BadgeTone, string> = {
	neutral: "gray",
	active: "teal",
	running: "orange",
	warning: "yellow",
	danger: "red",
}

export function Badge({ children, tone = "neutral", variant = "light", className }: BadgeProps) {
	return (
		<MantineBadge color={TONE_COLOR[tone]} variant={variant} className={className}>
			{children}
		</MantineBadge>
	)
}
