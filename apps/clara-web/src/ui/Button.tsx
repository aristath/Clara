import { Button as MantineButton } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's Button. App code imports from here, never from
 * @mantine/core, so the underlying library can be swapped by editing this file
 * alone. The prop surface is intentionally ours (tone, leftIcon), not Mantine's.
 */

export type ButtonVariant = "filled" | "light" | "subtle"
export type ButtonTone = "default" | "danger"
export type ButtonSize = "xs" | "sm" | "md"

export interface ButtonProps {
	children: ReactNode
	type?: "button" | "submit"
	variant?: ButtonVariant
	tone?: ButtonTone
	size?: ButtonSize
	disabled?: boolean
	loading?: boolean
	fullWidth?: boolean
	leftIcon?: ReactNode
	onClick?: () => void
	"aria-label"?: string
}

const TONE_COLOR: Record<ButtonTone, string | undefined> = {
	default: undefined,
	danger: "red",
}

export function Button({
	children,
	type = "button",
	variant = "filled",
	tone = "default",
	size = "sm",
	disabled,
	loading,
	fullWidth,
	leftIcon,
	onClick,
	"aria-label": ariaLabel,
}: ButtonProps) {
	return (
		<MantineButton
			type={type}
			variant={variant}
			color={TONE_COLOR[tone]}
			size={size}
			disabled={disabled}
			loading={loading}
			fullWidth={fullWidth}
			leftSection={leftIcon}
			onClick={onClick}
			aria-label={ariaLabel}
		>
			{children}
		</MantineButton>
	)
}
