import type { MCPServerConfig } from "$lib/types/settings"

export interface ToolGroup {
	id: string
	description: string
}

const GROUP_DESCRIPTIONS: Record<string, string> = {
	Automations: "Scheduled and recurring actions",
	Autonomy: "Choose when to return during self-directed time",
	Chat: "Create conversations, search previous chats and read messages",
	"Chat files": "Read and edit literal conversation archives",
	"Comic strips": "Generate and retrieve comic strips",
	Context: "Run subagents and load skills",
	"Conversation memory": "Read and write persistent notes for this conversation",
	Cooking: "Explore ingredients, dishes, pairings and recipes",
	Display: "Choose the dedicated phone screen, reach out, and read acknowledgement or availability",
	Documentation: "List and read Clara's documentation",
	Email: "Read, search, organize and compose email",
	Events: "Manage calendar events",
	Files: "Read and write files and list directories",
	Images: "Generate, edit, attach and inspect images",
	"Inner voice": "Start and manage private thought sessions",
	Lighting: "Control LEDs, colors and lighting animations",
	Loops: "Run repeated operations and retrieve their results",
	Media: "Browse and manage stored media and identity references",
	Memory: "Find, read, change or forget memories; save new memories with <remember>",
	"Memory details": "Advanced memory filters, labels, relationships and structured records",
	Models: "Delegate a private thought to another model",
	Notifications: "Post messages in the web Notifications conversation",
	Playbooks: "List and run reusable playbooks and inspect their runs",
	Presence: "Read and update presence",
	Scratchpad: "Persistent general-purpose text and structured notes",
	Shell: "Execute shell commands",
	Shortcodes: "Inspect and manage inline element recipes",
	Status: "Update visible interface status",
	Todos: "Manage tasks and completion",
	"Tool jobs": "Inspect, wait for or cancel jobs and read retained results",
	Videos: "Generate videos and Clara animations",
	Voice: "Speech input, transcription, voices, speech generation and sounds",
	Web: "Web search, URL reading and browser interaction",
	Identity: "Propose reviewed identity changes",
}

/** Stable category identifiers; the advertised list is built from the permitted registry. */
export function builtinGroup(category: string): ToolGroup {
	return {
		id:
			category
				.trim()
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, "-")
				.replace(/^-|-$/g, "") || "other",
		description: GROUP_DESCRIPTIONS[category] ?? category,
	}
}

/** Web adapters share a capability group with Core URL reading. Other sources keep their own identity. */
export function mcpGroup(server: MCPServerConfig): ToolGroup {
	if (server.group)
		return {
			id: server.group,
			description: server.group === "web" ? GROUP_DESCRIPTIONS.Web : server.group,
		}
	if (["searxng", "firefox"].includes(server.name.toLowerCase()))
		return { id: "web", description: GROUP_DESCRIPTIONS.Web }
	return {
		id: `mcp:${server.name}`,
		description: [server.description, server.title].find((value) => value?.trim()) ?? server.name,
	}
}
