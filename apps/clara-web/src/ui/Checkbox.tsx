import { Checkbox as MantineCheckbox } from "@mantine/core"

/** Proxy over Mantine's Checkbox. `onChange` yields the boolean checked state. */

export interface CheckboxProps {
	checked: boolean
	onChange: (checked: boolean) => void
	label?: string
	disabled?: boolean
	"aria-label"?: string
}

export function Checkbox({ checked, onChange, label, disabled, "aria-label": ariaLabel }: CheckboxProps) {
	return (
		<MantineCheckbox
			checked={checked}
			onChange={(event) => onChange(event.currentTarget.checked)}
			label={label}
			disabled={disabled}
			aria-label={ariaLabel}
		/>
	)
}
