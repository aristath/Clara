import { describe, it, expect } from "vitest"
import { validateDeviceSettings, validateUserPreferences } from "./settings-validation"
import { defaultWorkspace } from "./workspace"

it("validates guard settings including editable notices", () => {
	const guard = {
		enabled: false,
		preTurnPhrases: [],
		postTurnPhrases: ["Doing it now"],
		preTurnNotice: "Before {{matches}}",
		postTurnNotice: "After {{matches}}",
	}
	expect(
		validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
			toolIntentGuard: guard,
		}).toolIntentGuard,
	).toEqual(guard)
})

describe("presence context count", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	it.each([0, 1, 20])("accepts %i entries", (presenceContextMessages) => {
		expect(validateDeviceSettings({ ...base, presenceContextMessages }).presenceContextMessages).toBe(
			presenceContextMessages,
		)
	})
	it.each([-1, 1.5, "5", Infinity, null])("rejects invalid counts: %j", (presenceContextMessages) => {
		expect(() => validateDeviceSettings({ ...base, presenceContextMessages })).toThrow(/nonnegative integer/)
	})
})

describe("chat compaction settings", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	it("accepts a zero window, a router model and a free-form prompt", () => {
		expect(
			validateDeviceSettings({
				...base,
				chatCompaction: { recentMessages: 0, model: "gemma-cpu", prompt: "Summarize.\nKeep it short." },
			}).chatCompaction,
		).toEqual({ recentMessages: 0, model: "gemma-cpu", prompt: "Summarize.\nKeep it short." })
	})
	it.each([
		{ recentMessages: -1, model: "subconcious", prompt: "Summarize" },
		{ recentMessages: 1.5, model: "subconcious", prompt: "Summarize" },
		{ recentMessages: "10", model: "subconcious", prompt: "Summarize" },
		{ recentMessages: 10, model: " ", prompt: "Summarize" },
		{ recentMessages: 10, model: "subconcious", prompt: " " },
		null,
	])("rejects invalid configuration %j", (chatCompaction) => {
		expect(() => validateDeviceSettings({ ...base, chatCompaction })).toThrow()
	})
})

describe("audio output settings", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	it("accepts independently muted speech and breathing gains", () => {
		expect(validateDeviceSettings({ ...base, speechVolume: 0, breathingVolume: 0.4 })).toMatchObject({
			speechVolume: 0,
			breathingVolume: 0.4,
		})
	})
	it.each([-0.1, 1.1, NaN, Infinity, "0.5"])("rejects an invalid gain %s", (volume) => {
		for (const field of ["speechVolume", "breathingVolume"])
			expect(() => validateDeviceSettings({ ...base, [field]: volume })).toThrow(/between 0 and 1/)
	})
	it("keeps the default preset as an owned filename and rejects paths", () => {
		const preferences = { workspace: "" }
		expect(
			validateUserPreferences({ ...preferences, defaultBreathingPreset: "calm-slow-breathing.wav" })
				.defaultBreathingPreset,
		).toBe("calm-slow-breathing.wav")
		expect(validateUserPreferences({ ...preferences, defaultBreathingPreset: "" }).defaultBreathingPreset).toBe("")
		for (const name of ["../another-user/breath.wav", "/tmp/breath.wav", "calm.mp3", 12])
			expect(() => validateUserPreferences({ ...preferences, defaultBreathingPreset: name })).toThrow()
	})
	it("preserves an explicit disabled autoplay flag and stable output name", () => {
		expect(
			validateDeviceSettings({
				...base,
				audioOutputDevice: "alsa_output.usb-Jabra.analog-stereo",
				audioAutoPlay: false,
			}),
		).toMatchObject({ audioOutputDevice: "alsa_output.usb-Jabra.analog-stereo", audioAutoPlay: false })
	})
	it("accepts a stable microphone name and rejects paths or shell expressions", () => {
		expect(
			validateDeviceSettings({ ...base, audioInputDevice: "alsa_input.usb-Jabra.mono-fallback" }),
		).toMatchObject({ audioInputDevice: "alsa_input.usb-Jabra.mono-fallback" })
		for (const input of ["../../microphone", "$(command)"])
			expect(() => validateDeviceSettings({ ...base, audioInputDevice: input })).toThrow()
	})
	it.each([{ audioAutoPlay: "false" }, { audioOutputDevice: "../../speaker" }, { audioOutputDevice: "$(command)" }])(
		"rejects invalid output settings: %j",
		(input) => {
			expect(() => validateDeviceSettings({ ...base, ...input })).toThrow()
		},
	)
})

describe("validateDeviceSettings — postRunHook round-trip", () => {
	it("preserves postRunHook when present in input", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "qwen",
			mcpServers: [],
			postRunHook: { playbookId: "soul-update" },
		})
		expect(result.postRunHook).toEqual({ playbookId: "soul-update" })
	})

	it("omits postRunHook when not present in input", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
		})
		expect(result.postRunHook).toBeUndefined()
	})

	it("throws when postRunHook is malformed", () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [],
				postRunHook: { playbookId: 123 },
			}),
		).toThrow()
	})
})

describe("validateDeviceSettings — required fields", () => {
	it("throws when device settings are incomplete", () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
			}),
		).toThrow(/mcpServers/)
	})
})

describe("validateDeviceSettings — MCP servers", () => {
	it("rejects duplicate MCP server names", () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [
					{ name: "search", command: "first" },
					{ name: "search", command: "second" },
				],
			}),
		).toThrow(/unique/)
	})

	it("rejects discovery metadata over the context-safe limits", () => {
		const settings = (server: Record<string, unknown>) => ({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [{ name: "search", command: "server", ...server }],
		})

		expect(() => validateDeviceSettings(settings({ title: "t".repeat(121) }))).toThrow(/title.*120/)
		expect(() => validateDeviceSettings(settings({ description: "d".repeat(501) }))).toThrow(/description.*500/)
	})

	it.each(["", "Bad Group", "web ", "x".repeat(65), 42])("rejects malformed discovery group %j", (group) => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [{ name: "search", command: "server", group }],
			}),
		).toThrow(/group/)
	})

	it("preserves discovery groups, titles and descriptions", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [
				{
					name: "search",
					title: "Search",
					group: "web",
					description: "Search the public web",
					transport: "http",
					url: "http://localhost:8000/mcp",
				},
			],
		})

		expect(result.mcpServers[0]).toMatchObject({
			name: "search",
			title: "Search",
			group: "web",
			description: "Search the public web",
		})
	})

	it("preserves remote HTTP MCP headers", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [
				{
					name: "wallet",
					transport: "http",
					url: "https://mcp.wallet.budgetbakers.com",
					headers: { Authorization: "Bearer ${BUDGETBAKERS_MCP_TOKEN}" },
				},
			],
		})

		expect(result.mcpServers[0]).toEqual({
			name: "wallet",
			transport: "http",
			url: "https://mcp.wallet.budgetbakers.com",
			headers: { Authorization: "Bearer ${BUDGETBAKERS_MCP_TOKEN}" },
		})
	})

	it("preserves legacy HTTP adapter MCP configs", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [{ name: "adapter", transport: "http-adapter", url: "http://127.0.0.1:8892" }],
		})

		expect(result.mcpServers[0]).toEqual({
			name: "adapter",
			transport: "http-adapter",
			url: "http://127.0.0.1:8892",
		})
	})

	it("rejects malformed MCP headers", () => {
		expect(() =>
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [
					{ name: "wallet", transport: "http", url: "https://example.com", headers: { Authorization: 7 } },
				],
			}),
		).toThrow(/headers.Authorization/)
	})
})

describe("validateDeviceSettings — activityHeartbeatMs", () => {
	it("preserves a configured heartbeat interval", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			activityHeartbeatMs: 1750,
			mcpServers: [],
		})

		expect(result.activityHeartbeatMs).toBe(1750)
	})

	it("defaults the heartbeat interval when omitted", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
		})

		expect(result.activityHeartbeatMs).toBe(1500)
	})
})

describe("validateDeviceSettings — urlSummarizerBaseUrl", () => {
	it("preserves the configured URL summarizer service", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			urlSummarizerBaseUrl: " http://192.168.1.22:8890/ ",
			mcpServers: [],
		})

		expect(result.urlSummarizerBaseUrl).toBe("http://192.168.1.22:8890/")
	})
})

describe("validateDeviceSettings — toolPermissions", () => {
	it("preserves Chat permissions and drops obsolete separate profiles", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
			toolPermissions: {
				profiles: {
					chat: { default: "allow", tools: { run_shell: "deny" } },
					tasks: { default: "allow", tools: { event_item_add: "deny", event_item_change: "deny" } },
					autonomy: { default: "allow", tools: { run_shell: "deny", notify_user: "deny" } },
				},
			},
		})

		expect(result.toolPermissions?.profiles.chat).toMatchObject({
			default: "allow",
			tools: { run_shell: "deny" },
		})
		expect((result.toolPermissions?.profiles as Record<string, unknown>).autonomy).toBeUndefined()
	})
})

describe("validateDeviceSettings — autonomy", () => {
	it("preserves editable autonomy scheduling settings", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 60000, minIdleMs: 0 },
			},
		})

		expect(result.autonomy).toEqual({
			generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
			user: { enabled: true, intervalMs: 60000, minIdleMs: 0 },
		})
	})
})

describe("validateUserPreferences — workspace", () => {
	it("defaults to the active user workspace when empty", () => {
		const result = validateUserPreferences({
			workspace: "",
		})
		expect(result.workspace).toBe(defaultWorkspace())
	})

	it("preserves a configured workspace path", () => {
		const result = validateUserPreferences({
			workspace: "/data/custom-workspace",
		})
		expect(result.workspace).toBe("/data/custom-workspace")
	})

	it("falls back to the active user workspace for whitespace strings", () => {
		const result = validateUserPreferences({
			workspace: "   ",
		})
		expect(result.workspace).toBe(defaultWorkspace())
	})

	it("throws when user preferences are incomplete", () => {
		expect(() => validateUserPreferences({})).toThrow(/workspace/)
	})
})

describe("validateUserPreferences - retired compaction settings", () => {
	it("ignores old compaction preferences because context always rolls over the original file", () => {
		expect(
			validateUserPreferences({
				workspace: "/tmp",
				contextCompaction: { enabled: true, model: "old", reservePercent: 25 },
			}),
		).not.toHaveProperty("contextCompaction")
	})
})

describe("validateDeviceSettings — shared context policy", () => {
	it("round-trips independent recall controls including disabled counts", () => {
		const memoryContext = {
			enabled: true,
			user: { limit: 0, minScore: 0.5 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 1800,
		}
		expect(
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [],
				contextSize: 0,
				memoryContext,
			}).memoryContext,
		).toEqual(memoryContext)
	})

	it("preserves memory context settings when present", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
			contextSize: 0,
			memoryContext: {
				enabled: false,
				limit: 6,
				minScore: 0.42,
				maxChars: 1800,
				timeoutMs: 1200,
			},
		})

		expect(result.memoryContext).toEqual({
			enabled: false,
			limit: 6,
			minScore: 0.42,
			maxChars: 1800,
			timeoutMs: 1200,
		})
	})
})

describe("validateDeviceSettings — memoryStore", () => {
	it("preserves an explicit backend selector and rejects misspellings without changing the default", () => {
		const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
		expect(validateDeviceSettings({ ...base, memoryStore: { backend: "markdown" } }).memoryStore).toEqual({
			backend: "markdown",
			mem0: {},
		})
		expect(validateDeviceSettings({ ...base, memoryStore: {} }).memoryStore).toEqual({ mem0: {} })
		expect(() => validateDeviceSettings({ ...base, memoryStore: { backend: "markdonw" } })).toThrow(
			"memoryStore.backend",
		)
	})
	it("preserves Mem0 settings", () => {
		const result = validateDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			mcpServers: [],
			memoryStore: {
				mem0: {
					userId: " user-1 ",
					collectionName: " memories ",
					vectorStoreConfig: { host: "localhost", port: 6333 },
					vectorStoreProvider: "pgvector",
					embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
					embeddingBaseUrl: "http://localhost:8080/v1",
					embeddingApiKey: "embedding-key",
					embeddingDims: 768.8,
					disableHistory: true,
					infer: false,
					duplicateThreshold: 1.4,
				},
			},
		})

		expect(result.memoryStore).toEqual({
			mem0: {
				userId: "user-1",
				collectionName: "memories",
				vectorStoreConfig: { host: "localhost", port: 6333 },
				vectorStoreProvider: "pgvector",
				embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
				embeddingBaseUrl: "http://localhost:8080/v1",
				embeddingApiKey: "embedding-key",
				embeddingDims: 768,
				disableHistory: true,
				infer: false,
				duplicateThreshold: 1,
			},
		})
	})
})

describe("reasoning settings", () => {
	const base = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
	it("supports arbitrary model-specific effort labels and disabling the parameter", () => {
		expect(
			validateDeviceSettings({
				...base,
				reasoningLevels: [" quick ", "deep", "quick"],
				defaultReasoningEffort: "deep",
			}),
		).toMatchObject({ reasoningLevels: ["quick", "deep"], defaultReasoningEffort: "deep" })
		expect(validateDeviceSettings({ ...base, reasoningLevels: [], defaultReasoningEffort: "" })).toMatchObject({
			reasoningLevels: [],
		})
	})
	it.each([
		{ reasoningLevels: "low, xhigh" },
		{ reasoningLevels: [""] },
		{ reasoningLevels: [2] },
		{ reasoningLevels: ["low,high"] },
		{ defaultReasoningEffort: "high" },
	])("rejects invalid reasoning settings: %j", (input) => {
		expect(() => validateDeviceSettings({ ...base, ...input })).toThrow()
	})
})

describe("settings scope enforcement", () => {
	it.each([{ contextSize: 0 }, { memoryContext: { enabled: false } }])(
		"rejects global policy on the profile endpoint: %j",
		(policy) => {
			expect(() => validateUserPreferences({ workspace: "/tmp", ...policy })).toThrow(/shared device settings/)
		},
	)
	it.each([-1, 1.5, Infinity, "256000", null])("rejects invalid global context size %j", (contextSize) => {
		expect(() =>
			validateDeviceSettings({ llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [], contextSize }),
		).toThrow(/nonnegative integer/)
	})
	it("preserves the chosen inner model in a device save", () => {
		expect(
			validateDeviceSettings({
				llmBaseUrl: "",
				llmApiKey: "",
				defaultModel: "",
				mcpServers: [],
				innerVoiceModel: "cpu-reflection",
			}).innerVoiceModel,
		).toBe("cpu-reflection")
	})
})

it.each(["revisionPrompt", "reviewPrompt"] as const)("validates the optional memory %s", (field) => {
	expect(
		validateDeviceSettings({
			mcpServers: [],
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			memoryStore: { backend: "markdown", [field]: "Custom instruction" },
		}).memoryStore?.[field],
	).toBe("Custom instruction")
	expect(() =>
		validateDeviceSettings({
			mcpServers: [],
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			memoryStore: { backend: "markdown", [field]: 17 },
		}),
	).toThrow(`memoryStore.${field}`)
})
