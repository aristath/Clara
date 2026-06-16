import { Loader } from "@mantine/core"

/** Proxy over Mantine's Loader: a small indeterminate progress indicator. */

export interface SpinnerProps {
	size?: number | "xs" | "sm" | "md"
	"aria-label"?: string
}

export function Spinner({ size = "sm", "aria-label": ariaLabel }: SpinnerProps) {
	return <Loader size={size} aria-label={ariaLabel} />
}
