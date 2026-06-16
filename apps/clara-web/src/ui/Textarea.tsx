import { Textarea as MantineTextarea } from "@mantine/core"
import type { KeyboardEvent } from "react"

/**
 * Proxy over Mantine's Textarea. `onChange` yields the string value; the raw
 * keyboard event is still exposed for Enter-to-send / Escape handling.
 */

export interface TextareaProps {
	value: string
	onChange: (value: string) => void
	onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
	label?: string
	placeholder?: string
	"aria-label"?: string
	autosize?: boolean
	minRows?: number
	maxRows?: number
	disabled?: boolean
	autoFocus?: boolean
	className?: string
}

export function Textarea({
	value,
	onChange,
	onKeyDown,
	label,
	placeholder,
	"aria-label": ariaLabel,
	autosize,
	minRows,
	maxRows,
	disabled,
	autoFocus,
	className,
}: TextareaProps) {
	return (
		<MantineTextarea
			value={value}
			onChange={(event) => onChange(event.currentTarget.value)}
			onKeyDown={onKeyDown}
			label={label}
			placeholder={placeholder}
			aria-label={ariaLabel}
			autosize={autosize}
			minRows={minRows}
			maxRows={maxRows}
			disabled={disabled}
			autoFocus={autoFocus}
			className={className}
		/>
	)
}
