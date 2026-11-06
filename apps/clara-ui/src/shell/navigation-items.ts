/** Route data for native navigation. */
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
	{ to: "/settings/runtime", label: "Settings" },
	{ to: "/connect", label: "Connect" },
	{ to: "/diagnostics", label: "Diagnostics" },
]

export const settingsSections = [
	{ key: "runtime", label: "Runtime", href: "/settings/runtime" },
	{ key: "sounds", label: "Sound library", href: "/settings/sound-library" },
	{ key: "model-templates", label: "Model templates", href: "/settings/model-templates" },
	{ key: "identity", label: "Identity", href: "/settings/identity" },
	{ key: "automation", label: "Automation", href: "/settings/automation" },
	{ key: "memory", label: "Memory", href: "/settings/memory" },
	{ key: "compaction", label: "Compaction", href: "/settings/compaction" },
	{ key: "tools", label: "Tools", href: "/settings/tools" },
	{ key: "raw", label: "Raw", href: "/settings/raw" },
]

/** Administration belongs to Songya; keep the current browser hostname on phones and desktop. */
export function destinationHref(path: string, base: string): string {
	if (path !== "/memory") return path
	const url = new URL("/", base)
	url.protocol = "http:"
	url.port = "8664"
	return url.href
}
