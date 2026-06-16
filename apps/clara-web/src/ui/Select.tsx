import { Select as MantineSelect } from "@mantine/core"

/** Proxy over Mantine's Select. `onChange` yields the chosen value (never null). */

export interface SelectOption {
	value: string
	label: string
}

export interface SelectProps {
	value: string
	onChange: (value: string) => void
	data: SelectOption[]
	label?: string
	disabled?: boolean
}

export function Select({ value, onChange, data, label, disabled }: SelectProps) {
	return (
		<MantineSelect
			value={value}
			onChange={(next) => onChange(next ?? value)}
			data={data}
			label={label}
			disabled={disabled}
			allowDeselect={false}
		/>
	)
}
