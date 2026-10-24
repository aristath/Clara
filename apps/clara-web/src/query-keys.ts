export const queryKeys = {
	agents: ["agents"] as const,
	assets: ["assets"] as const,
	auth: ["auth"] as const,
	bootstrap: ["bootstrap"] as const,
	diagnostics: ["diagnostics"] as const,
	health: ["health"] as const,
	identity: ["identity"] as const,
	autonomyHeartbeat: ["autonomy-heartbeat"] as const,
	settings: ["settings"] as const,
	skills: ["skills"] as const,
	tools: ["tools"] as const,
	users: ["users"] as const,
	userProfile: ["user-profile"] as const,
	automations: {
		all: ["automations"] as const,
		list: (archived: "active" | "archived" | "all") => ["automations", archived] as const,
		history: (id: string) => ["automation-history", id] as const,
	},

	files: {
		all: ["files"] as const,
		list: (path: string) => ["files", path] as const,
		contentAll: ["file-content"] as const,
		content: (path: string | null | undefined) => ["file-content", path] as const,
	},

	memory: {
		all: ["memory"] as const,
		detail: (id: string | null) => ["memory", id] as const,
		listAll: ["memories"] as const,
		list: (query: string, filters: Record<string, unknown>, offset: number) =>
			["memories", query, filters, offset] as const,
		stats: ["memory-stats"] as const,
	},

	runs: {
		all: ["runs"] as const,
		detailAll: ["run"] as const,
		detail: (id: string | null) => ["run", id] as const,
	},

	sessions: {
		all: ["sessions"] as const,
		list: (archived = false) => ["sessions", archived] as const,
		messagesAll: ["session-messages"] as const,
		messages: (id: string | null) => ["session-messages", id] as const,
	},

	mobile: {
		all: ["mobile"] as const,
		status: ["mobile", "status"] as const,
		qr: ["mobile", "qr"] as const,
		devices: ["mobile", "devices"] as const,
	},
	playbooks: {
		all: ["playbooks"] as const,
		detail: (id: string | null) => ["playbook", id] as const,
		files: (id: string | null) => ["playbook-files", id] as const,
		file: (id: string | null, name: string | null) => ["playbook-file", id, name] as const,
	},
}
