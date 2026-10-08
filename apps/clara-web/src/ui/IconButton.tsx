import { ActionIcon } from "@mantine/core"
import { forwardRef, type ReactNode } from "react"

/**
 * Proxy over Mantine's ActionIcon: a square, icon-only button. An aria-label is
 * required because the button has no text content.
 */

export type IconButtonVariant = "subtle" | "light" | "filled"
export type IconButtonTone = "default" | "danger"
export type IconButtonSize = "sm" | "md" | "lg"

export interface IconButtonProps {
	children: ReactNode
	"aria-label": string
	"aria-pressed"?: boolean
	onClick?: () => void
	variant?: IconButtonVariant
	tone?: IconButtonTone
	size?: IconButtonSize
	disabled?: boolean
	loading?: boolean
	type?: "button" | "submit"
}

const TONE_COLOR: Record<IconButtonTone, string | undefined> = {
	default: undefined,
	danger: "red",
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
	{
		children,
		"aria-label": ariaLabel,
		"aria-pressed": ariaPressed,
		onClick,
		variant = "subtle",
		tone = "default",
		size = "md",
		disabled,
		loading,
		type = "button",
	},
	ref,
) {
	return (
		<ActionIcon
			ref={ref}
			aria-label={ariaLabel}
			aria-pressed={ariaPressed}
			onClick={onClick}
			variant={variant}
			color={TONE_COLOR[tone]}
			size={size}
			disabled={disabled}
			loading={loading}
			type={type}
		>
			{children}
		</ActionIcon>
	)
})
