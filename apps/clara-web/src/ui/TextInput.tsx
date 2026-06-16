import { TextInput as MantineTextInput } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's TextInput. `onChange` hands back the string value
 * directly so callers never touch the DOM event.
 */

export interface TextInputProps {
	value: string
	onChange: (value: string) => void
	placeholder?: string
	"aria-label"?: string
	leftIcon?: ReactNode
	type?: "text" | "search"
	autoFocus?: boolean
	disabled?: boolean
	className?: string
}

export function TextInput({
	value,
	onChange,
	placeholder,
	"aria-label": ariaLabel,
	leftIcon,
	type = "text",
	autoFocus,
	disabled,
	className,
}: TextInputProps) {
	return (
		<MantineTextInput
			value={value}
			onChange={(event) => onChange(event.currentTarget.value)}
			placeholder={placeholder}
			aria-label={ariaLabel}
			leftSection={leftIcon}
			type={type}
			autoFocus={autoFocus}
			disabled={disabled}
			className={className}
		/>
	)
}
