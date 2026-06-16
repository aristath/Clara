import { Text as MantineText } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's Text. `tone` and `weight` are our own vocabulary so the
 * rest of the app never reaches for Mantine's `c` / `fw` / `tt` props directly.
 */

export type TextSize = "xs" | "sm" | "md" | "lg"
export type TextTone = "default" | "dimmed" | "danger"

export interface TextProps {
	children: ReactNode
	size?: TextSize
	tone?: TextTone
	weight?: number
	lineClamp?: number
	uppercase?: boolean
	span?: boolean
	className?: string
}

const TONE_COLOR: Record<TextTone, string | undefined> = {
	default: undefined,
	dimmed: "dimmed",
	danger: "red",
}

export function Text({
	children,
	size = "md",
	tone = "default",
	weight,
	lineClamp,
	uppercase,
	span,
	className,
}: TextProps) {
	return (
		<MantineText
			size={size}
			c={TONE_COLOR[tone]}
			fw={weight}
			lineClamp={lineClamp}
			tt={uppercase ? "uppercase" : undefined}
			span={span}
			className={className}
		>
			{children}
		</MantineText>
	)
}
