import {
	Activity,
	Brain,
	CalendarDays,
	Files,
	Gauge,
	Images,
	ListChecks,
	ListTodo,
	MessageSquareText,
	PlaySquare,
	Settings,
	SmilePlus,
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
	{ to: "/tasks", label: "Tasks", icon: ListChecks },
	{ to: "/runs", label: "Runs", icon: PlaySquare },
	{ to: "/files", label: "Files", icon: Files },
	{ to: "/artifacts", label: "Artifacts", icon: Images },
	{ to: "/avatar", label: "Avatar", icon: SmilePlus },
	{ to: "/memory", label: "Memory", icon: Brain },
	{ to: "/skills", label: "Skills", icon: Sparkles },
	{ to: "/settings", label: "Settings", icon: Settings },
	{ to: "/diagnostics", label: "Diagnostics", icon: Activity },
]
