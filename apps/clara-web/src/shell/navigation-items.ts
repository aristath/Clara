/** Route data shared by the React reference and native navigation. */
export const primaryDestinations = [
	{ to: "/chat", label: "Chat" },
	{ to: "/calendar", label: "Calendar" },
	{ to: "/todos", label: "Todos" },
]
export const moreDestinations = [
	{ to: "/overview", label: "Overview" },
	{ to: "/profile", label: "Profile" },
	{ to: "/playbooks", label: "Playbooks" },
	{ to: "/runs", label: "Runs" },
	{ to: "/desktop", label: "Desktop" },
	{ to: "/files", label: "Files" },
	{ to: "/media", label: "Media library" },
	{ to: "/memory", label: "Memories" },
	{ to: "/skills", label: "Skills" },
	{ to: "/settings", label: "Settings" },
	{ to: "/connect", label: "Connect" },
	{ to: "/diagnostics", label: "Diagnostics" },
]

/** Administration belongs to Songya; keep the current browser hostname on phones and desktop. */
export function destinationHref(path: string, base: string): string {
	if (path !== "/memory") return path
	const url = new URL("/", base)
	url.protocol = "http:"
	url.port = "8664"
	return url.href
}
