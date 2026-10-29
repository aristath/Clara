import { TextInput as MantineTextInput } from "@mantine/core"
import type { ReactNode } from "react"

/**
 * Proxy over Mantine's TextInput. `onChange` yields the string value directly
 * so callers never touch the DOM event.
 */

export type TextInputType = "text" | "search" | "date" | "datetime-local" | "time" | "number" | "email"

export interface TextInputProps {
	value: string
	onChange: (value: string) => void
	label?: string
	placeholder?: string
	"aria-label"?: string
	leftIcon?: ReactNode
	type?: TextInputType
	step?: string | number
	required?: boolean
	autoFocus?: boolean
	disabled?: boolean
	className?: string
}

export function TextInput({
	value,
	onChange,
	label,
	placeholder,
	"aria-label": ariaLabel,
	leftIcon,
	type = "text",
	step,
	required,
	autoFocus,
	disabled,
	className,
}: TextInputProps) {
	return (
		<MantineTextInput
			value={value}
			onChange={(event) => onChange(event.currentTarget.value)}
			label={label}
			placeholder={placeholder}
			aria-label={ariaLabel}
			leftSection={leftIcon}
			type={type}
			step={step}
			required={required}
			autoFocus={autoFocus}
			disabled={disabled}
			className={className}
		/>
	)
}
