import { Text } from "@/ui"
import type { NavIcon } from "./nav-items"

export interface NavRowProps {
	icon: NavIcon
	label: string
	active?: boolean
	onClick: () => void
}

/** A single tappable navigation row: leading icon, label, active highlight. */
export function NavRow({ icon: Icon, label, active, onClick }: NavRowProps) {
	return (
		<button type="button" className={active ? "nav-row active" : "nav-row"} onClick={onClick} aria-current={active}>
			<Icon size={19} strokeWidth={1.8} />
			<Text span>{label}</Text>
		</button>
	)
}
