import { SegmentedControl as MantineSegmentedControl } from "@mantine/core"

/** Proxy over Mantine's SegmentedControl: a compact single-choice switch. */

export interface SegmentOption {
	value: string
	label: string
}

export interface SegmentedControlProps {
	value: string
	onChange: (value: string) => void
	data: SegmentOption[]
	fullWidth?: boolean
}

export function SegmentedControl({ value, onChange, data, fullWidth }: SegmentedControlProps) {
	return <MantineSegmentedControl size="xs" value={value} onChange={onChange} data={data} fullWidth={fullWidth} />
}
