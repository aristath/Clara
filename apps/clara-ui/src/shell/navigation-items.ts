/** Route data for native navigation. */
export const primaryDestinations = [
	{
		to: "/chat",
		label: "Chat",
		icon: "M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.5 8.5 0 0 1 8 8v.5Z",
	},
	{
		to: "/calendar",
		label: "Calendar",
		icon: "M8 2v4m8-4v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
	},
	{ to: "/todos", label: "Todos", icon: "m3 6 2 2 4-4M12 6h9M3 13h2m7 0h9M3 20h2m7 0h9" },
]
export const moreDestinations = [
	{ to: "/overview", label: "Overview", icon: "M4.9 19a9 9 0 1 1 14.2 0M12 12l4-4M3 12h2M12 3v2m7 7h2" },
	{ to: "/profile", label: "Profile", icon: "M20 21v-2a7 7 0 0 0-14 0v2M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z" },
	{ to: "/playbooks", label: "Playbooks", icon: "m3 6 2 2 3-4M11 6h10M3 12l2 2 3-4m3 2h10M3 18l2 2 3-4m3 2h10" },
	{ to: "/desktop", label: "Desktop", icon: "M4 3h16a1 1 0 0 1 1 1v13H3V4a1 1 0 0 1 1-1Zm8 14v5m-4 0h8" },
	{ to: "/files", label: "Files", icon: "M14 2H6v16h14V8Zm0 0v6h6M2 6v16h14" },
	{
		to: "/media",
		label: "Media library",
		icon: "M4 3h16v18H4Zm0 13 5-5 4 4 3-3 4 4M11 8a1 1 0 1 1-2 0 1 1 0 0 1 2 0Z",
	},
	{
		to: "/memory",
		label: "Memories",
		icon: "M12 4c-4-4-9 1-6 4-4 1-4 7 0 8-1 4 4 6 6 3 2 3 7 1 6-3 4-1 4-7 0-8 3-3-2-8-6-4Zm0 0v15",
	},
	{ to: "/skills", label: "Skills", icon: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5ZM21 2v4m-2-2h4" },
	{
		to: "/settings/runtime",
		label: "Settings",
		icon: "M10 2h4l1 3 2 1 3-1 2 4-2 2v2l2 2-2 4-3-1-2 1-1 3h-4l-1-3-2-1-3 1-2-4 2-2v-2L2 9l2-4 3 1 2-1 1-3ZM15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z",
	},
	{ to: "/connect", label: "Connect", icon: "M3 3h6v6H3Zm12 0h6v6h-6ZM3 15h6v6H3Zm12 0h2v2h4v4h-6Zm6-3v2m-9-2v9" },
	{ to: "/diagnostics", label: "Diagnostics", icon: "M2 12h5l3-9 4 18 3-9h5" },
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
