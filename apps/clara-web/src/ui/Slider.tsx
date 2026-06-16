import { Slider as MantineSlider } from "@mantine/core"

/** Proxy over Mantine's Slider. `onChange` yields the numeric value directly. */

export interface SliderProps {
	value: number
	onChange: (value: number) => void
	min?: number
	max?: number
	step?: number
	disabled?: boolean
	"aria-label"?: string
	className?: string
}

export function Slider({
	value,
	onChange,
	min = 0,
	max = 1,
	step = 0.05,
	disabled,
	"aria-label": ariaLabel,
	className,
}: SliderProps) {
	return (
		<MantineSlider
			value={value}
			onChange={onChange}
			min={min}
			max={max}
			step={step}
			disabled={disabled}
			aria-label={ariaLabel}
			className={className}
		/>
	)
}
