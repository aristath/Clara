import {
	Activity,
	Brain,
	CalendarDays,
	Files,
	Gauge,
	Monitor,
	Images,
	ListChecks,
	ListTodo,
	MessageSquareText,
	QrCode,
	PlaySquare,
	Settings,
	Sparkles,
	UserCog,
} from "lucide-react"
import type { ComponentType } from "react"
import { primaryDestinations, moreDestinations } from "./navigation-items"

/** Structural icon type so nav data never depends on lucide's exported type name. */
export type NavIcon = ComponentType<{ size?: number | string; strokeWidth?: number | string }>

export interface NavItem {
	to: string
	label: string
	icon: NavIcon
}

const icons: Record<string, NavIcon> = {
	"/chat": MessageSquareText,
	"/calendar": CalendarDays,
	"/todos": ListTodo,
	"/overview": Gauge,
	"/profile": UserCog,
	"/playbooks": ListChecks,
	"/runs": PlaySquare,
	"/desktop": Monitor,
	"/files": Files,
	"/media": Images,
	"/memory": Brain,
	"/skills": Sparkles,
	"/settings": Settings,
	"/connect": QrCode,
	"/diagnostics": Activity,
}
/** Thumb-reachable destinations shown at the top of the drawer. */
export const PRIMARY_NAV: NavItem[] = primaryDestinations.map((item) => ({ ...item, icon: icons[item.to] }))
/** Every secondary route remains available through More. */
export const MORE_NAV: NavItem[] = moreDestinations.map((item) => ({ ...item, icon: icons[item.to] }))
