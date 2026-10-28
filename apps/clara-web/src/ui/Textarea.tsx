import { Textarea as MantineTextarea } from "@mantine/core"
import type { AriaRole, FocusEventHandler, KeyboardEvent, ReactEventHandler, Ref } from "react"

/**
 * Proxy over Mantine's Textarea. `onChange` yields the string value; the raw
 * keyboard event is still exposed for Enter-to-send / Escape handling.
 */

export interface TextareaProps {
	ref?: Ref<HTMLTextAreaElement>
	value: string
	onChange: (value: string) => void
	onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => void
	onSelect?: ReactEventHandler<HTMLTextAreaElement>
	onFocus?: FocusEventHandler<HTMLTextAreaElement>
	onBlur?: FocusEventHandler<HTMLTextAreaElement>
	role?: AriaRole
	"aria-autocomplete"?: "list"
	"aria-controls"?: string
	"aria-expanded"?: boolean
	"aria-activedescendant"?: string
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
	ref,
	value,
	onChange,
	onKeyDown,
	onSelect,
	onFocus,
	onBlur,
	role,
	"aria-autocomplete": ariaAutocomplete,
	"aria-controls": ariaControls,
	"aria-expanded": ariaExpanded,
	"aria-activedescendant": ariaActiveDescendant,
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
			ref={ref}
			value={value}
			onChange={(event) => onChange(event.currentTarget.value)}
			onKeyDown={onKeyDown}
			onSelect={onSelect}
			onFocus={onFocus}
			onBlur={onBlur}
			role={role}
			aria-autocomplete={ariaAutocomplete}
			aria-controls={ariaControls}
			aria-expanded={ariaExpanded}
			aria-activedescendant={ariaActiveDescendant}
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
