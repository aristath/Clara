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

/** Structural icon type so nav data never depends on lucide's exported type name. */
export type NavIcon = ComponentType<{ size?: number | string; strokeWidth?: number | string }>

export interface NavItem {
	to: string
	label: string
	icon: NavIcon
}

/** Thumb-reachable destinations shown at the top of the drawer. */
export const PRIMARY_NAV: NavItem[] = [
	{ to: "/chat", label: "Chat", icon: MessageSquareText },
	{ to: "/calendar", label: "Calendar", icon: CalendarDays },
	{ to: "/todos", label: "Todos", icon: ListTodo },
]

/** Everything else, reached through the "More" screen. Nothing is dropped. */
export const MORE_NAV: NavItem[] = [
	{ to: "/overview", label: "Overview", icon: Gauge },
	{ to: "/profile", label: "Profile", icon: UserCog },
	{ to: "/playbooks", label: "Playbooks", icon: ListChecks },
	{ to: "/runs", label: "Runs", icon: PlaySquare },
	{ to: "/desktop", label: "Desktop", icon: Monitor },
	{ to: "/files", label: "Files", icon: Files },
	{ to: "/media", label: "Media library", icon: Images },
	{ to: "/memory", label: "Memories", icon: Brain },
	{ to: "/skills", label: "Skills", icon: Sparkles },
	{ to: "/settings", label: "Settings", icon: Settings },
	{ to: "/connect", label: "Connect", icon: QrCode },
	{ to: "/diagnostics", label: "Diagnostics", icon: Activity },
]
