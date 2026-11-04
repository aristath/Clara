import { fixtureSession, fixtureSessionChange, fixtureMessage } from "../../../../../lib/server/chat/file-test-support"
import { chatStore } from "$lib/server/chat/file-store"
import * as bridge from "$lib/server/chat/conversation-engine"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createRunToolExposure } from "$lib/server/chat/tool-exposure"
import { toolResultToText } from "$lib/server/tools/types"
import { sessionAdvancedToolsEnabled } from "$lib/server/chat/advanced-tools"
import { assertToolAllowed } from "$lib/server/tools/permissions"
const voice = vi.hoisted(() => ({
	settings: {
		wakeWord: { enabled: false, phrase: "Clara", sessionId: "", threshold: 0.1, userId: "user-1", mode: "wake" },
	},
	configure: vi.fn(),
	user: "user-1",
}))
vi.mock("$lib/server/core/settings", () => ({
	loadDeviceSettings: () => voice.settings,
	saveDeviceSettings: (settings: typeof voice.settings) => {
		voice.settings = settings
	},
}))
vi.mock("$lib/server/core/users", async (original) => ({
	...(await original<typeof import("$lib/server/core/users")>()),
	currentUserId: () => voice.user,
}))
vi.mock("$lib/server/audio/voice-listener", () => ({ configureVoiceListener: voice.configure }))
let files: ReturnType<typeof chatStore>
beforeAll(() => {
	files = chatStore()
})
const { DELETE, GET, PUT } = await import("./route")
const SESSION_ID = "sess-1"
beforeEach(() => {
	voice.settings.wakeWord = {
		enabled: false,
		phrase: "Clara",
		sessionId: "",
		threshold: 0.1,
		userId: "user-1",
		mode: "wake",
	}
	voice.user = "user-1"
	voice.configure.mockClear()
	files.delete(SESSION_ID)
	fixtureSession(files, SESSION_ID, "Test", 1000, 1000, null)
})
function makeEvent(body: unknown, id = SESSION_ID) {
	return {
		params: { id } as Record<string, string>,
		request: new Request("http://test/api/sessions/sess-1", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as unknown as Parameters<typeof PUT>[0]
}
describe("session route", () => {
	it("exposes Notifications as a normal web conversation", async () => {
		fixtureSession(files, "system_notifications", "Notifications", 1, 1, null)
		const event = makeEvent({ name: "Notices" }, "system_notifications")
		expect((await GET(event)).status).toBe(200)
		expect((await PUT(event)).status).toBe(200)
		expect(files.session("system_notifications")).toMatchObject({ name: "Notices" })
		expect((await DELETE(event)).status).toBe(200)
		expect(files.session("system_notifications")).toBeNull()
	})
	it("persists a brain per chat without changing other metadata or starting voice work", async () => {
		fixtureSessionChange(files, SESSION_ID, { meta: { custom: "preserved" } })
		fixtureSession(files, "brain-other", "Other", 1000, 1000, null)
		try {
			expect(await (await GET(makeEvent({}))).json()).toMatchObject({ chat_brain: "normal" })
			expect(await (await PUT(makeEvent({ chat_brain: "subconscious" }))).json()).toMatchObject({
				chat_brain: "subconscious",
			})
			expect(await (await GET(makeEvent({}))).json()).toMatchObject({ chat_brain: "subconscious" })
			expect(JSON.parse(files.session(SESSION_ID)!.meta)).toEqual({
				custom: "preserved",
				chat_brain: "subconscious",
			})
			expect(await (await GET(makeEvent({}, "brain-other"))).json()).toMatchObject({ chat_brain: "normal" })
			await PUT(makeEvent({ chat_brain: "normal" }))
			expect(await (await GET(makeEvent({}))).json()).toMatchObject({ chat_brain: "normal" })
			expect(voice.configure).not.toHaveBeenCalled()
		} finally {
			files.delete("brain-other")
		}
	})
	it.each(["subconcious", "", 1, null, true, {}, []])("rejects an invalid chat brain: %j", async (chat_brain) => {
		await expect(PUT(makeEvent({ chat_brain }))).rejects.toMatchObject({ status: 400 })
	})
	it("persists a per-chat effort without changing other metadata or sessions", async () => {
		fixtureSessionChange(files, SESSION_ID, {
			meta: JSON.parse(JSON.stringify({ custom: "preserved" })),
			updated_at: 1000,
		})
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: null })
		await PUT(makeEvent({ reasoning_effort: "low" }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: "low" })
		expect(
			JSON.parse(
				(
					files.session(SESSION_ID) as {
						meta: string
					}
				).meta,
			),
		).toEqual({
			custom: "preserved",
			reasoning_effort: "low",
		})
		fixtureSession(files, "reasoning-other", "Other", 1000, 1000, null)
		try {
			expect(await (await GET(makeEvent({}, "reasoning-other"))).json()).toMatchObject({ reasoning_effort: null })
		} finally {
			files.delete("reasoning-other")
		}
		await PUT(makeEvent({ reasoning_effort: null }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: null })
	})
	it("persists off and allows switching back to a reasoning level", async () => {
		await PUT(makeEvent({ reasoning_effort: "off" }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: "off" })
		await PUT(makeEvent({ reasoning_effort: "low" }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: "low" })
	})
	it.each(["high", "", 1, [], {}])("rejects an effort outside configured levels: %j", async (effort) => {
		await expect(PUT(makeEvent({ reasoning_effort: effort }))).rejects.toMatchObject({ status: 400 })
	})
	it("defaults advanced tools off and persists the choice only for the selected session", async () => {
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: false })
		fixtureSessionChange(files, SESSION_ID, {
			meta: JSON.parse(JSON.stringify({ custom: "preserved" })),
			updated_at: 1000,
		})
		expect(await (await PUT(makeEvent({ advanced_tools_enabled: true }))).json()).toMatchObject({
			advanced_tools_enabled: true,
		})
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: true })
		fixtureSession(files, "advanced-other", "Other", 1000, 1000, null)
		try {
			expect(await (await GET(makeEvent({}, "advanced-other"))).json()).toMatchObject({
				advanced_tools_enabled: false,
			})
			await PUT(makeEvent({ advanced_tools_enabled: false }))
			expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: false })
			expect(
				JSON.parse(
					(
						files.session(SESSION_ID) as {
							meta: string
						}
					).meta,
				),
			).toEqual({
				custom: "preserved",
				advanced_tools_enabled: false,
			})
		} finally {
			files.delete("advanced-other")
		}
	})
	it.each(["true", 1, null])("rejects malformed advanced tools preference: %j", async (value) => {
		await expect(PUT(makeEvent({ advanced_tools_enabled: value }))).rejects.toMatchObject({ status: 400 })
	})
	it("keeps file reads available while gating and revoking writes and shell, including workers", async () => {
		const scope = { profile: "chat" as const, settings: {}, sessionId: SESSION_ID }
		const exposure = createRunToolExposure({
			permissionScope: scope,
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		const search = async (query: string) =>
			(
				JSON.parse(
					toolResultToText(
						await exposure.execute("tools_list", { group: query === "run_shell" ? "shell" : "files" }),
					),
				) as {
					tools: {
						name: string
					}[]
				}
			).tools.map((tool) => tool.name)
		expect(await search("run_shell")).toEqual([])
		expect(await search("write_file")).toEqual(expect.arrayContaining(["read_file", "list_directory"]))
		expect(await search("write_file")).not.toContain("write_file")
		expect(toolResultToText(await exposure.execute("read_file", { path: files.path(SESSION_ID) }))).toContain(
			SESSION_ID,
		)
		expect(toolResultToText(await exposure.execute("list_directory", { path: files.directory }))).toContain(
			`${SESSION_ID}.md`,
		)
		await expect(exposure.execute("run_shell", { command: "must not execute" })).rejects.toThrow(
			"requires advanced tools",
		)
		for (const name of ["write_file", "run_shell"])
			await expect(
				exposure.dispatch!(name, {}, `blocked-${name}`, {
					runId: "blocked",
					sessionId: SESSION_ID,
					workspace: files.directory,
				}),
			).rejects.toThrow("requires advanced tools")
		await PUT(makeEvent({ advanced_tools_enabled: true }))
		expect(await search("run_shell")).toContain("run_shell")
		expect(await search("write_file")).toContain("write_file")
		expect(
			exposure.visibleTools().some((tool) => tool.type === "function" && tool.function.name === "write_file"),
		).toBe(true)
		fixtureSession(files, "advanced-worker", "Worker", 1000, 1000, null)
		fixtureSessionChange(files, "advanced-worker", {
			meta: JSON.parse(
				JSON.stringify({
					system: { kind: "worker", jobId: "test-job", ownerUserId: "user-1", parentSessionId: SESSION_ID },
				}),
			),
			updated_at: 1000,
		})
		try {
			expect(sessionAdvancedToolsEnabled("advanced-worker")).toBe(true)
			expect(() =>
				assertToolAllowed(
					{
						...scope,
						settings: {
							toolPermissions: { profiles: { chat: { default: "allow", tools: { read_file: "deny" } } } },
						},
					},
					"read_file",
				),
			).toThrow("denied")
			await PUT(makeEvent({ advanced_tools_enabled: false }))
			expect(sessionAdvancedToolsEnabled("advanced-worker")).toBe(false)
			expect(await search("write_file")).toEqual(expect.arrayContaining(["read_file", "list_directory"]))
			expect(await search("write_file")).not.toContain("write_file")
			for (const name of ["read_file", "list_directory"])
				expect(() => assertToolAllowed({ ...scope, sessionId: "advanced-worker" }, name)).not.toThrow()
			for (const name of ["write_file", "run_shell"])
				expect(() => assertToolAllowed({ ...scope, sessionId: "advanced-worker" }, name)).toThrow(
					"requires advanced tools",
				)
			await expect(
				exposure.execute("write_file", { path: "must-not-write", content: "blocked" }),
			).rejects.toThrow("requires advanced tools")
		} finally {
			files.delete("advanced-worker")
		}
	})
	it("accepts string and null agent_id values", async () => {
		await PUT(makeEvent({ agent_id: "magi" }))
		expect(
			(
				files.session(SESSION_ID) as {
					agent_id: string | null
				}
			).agent_id,
		).toBe("magi")
		await PUT(makeEvent({ agent_id: null }))
		expect(
			(
				files.session(SESSION_ID) as {
					agent_id: string | null
				}
			).agent_id,
		).toBeNull()
	})
	it("rejects non-string agent_id values with a 400", async () => {
		await expect(PUT(makeEvent({ agent_id: 123 }))).rejects.toMatchObject({ status: 400 })
	})
	it("rejects non-string name values with a 400", async () => {
		await expect(PUT(makeEvent({ name: { bad: true } }))).rejects.toMatchObject({ status: 400 })
	})
	it("trims renamed sessions before saving", async () => {
		const response = await PUT(makeEvent({ name: "  Portfolio review  " }))
		const session = (await response.json()) as {
			name: string
		}
		expect(session.name).toBe("Portfolio review")
		expect(files.session(SESSION_ID)).toMatchObject({ name: "Portfolio review", name_source: "manual" })
	})
	it("resets blank session names from the conversation instead of a date", async () => {
		fixtureMessage(files, SESSION_ID, "user", "Plan the kitchen renovation budget and timeline", 1001)
		const response = await PUT(makeEvent({ name: "   " }))
		const session = (await response.json()) as {
			name: string
			name_source: string
		}
		expect(session.name).toBe("Plan the kitchen renovation budget and timeline")
		expect(session.name_source).toBe("fallback")
	})
	it("archives and unarchives a session", async () => {
		await PUT(makeEvent({ archived: true }))
		expect(
			(
				files.session(SESSION_ID) as {
					archived_at: number | null
				}
			).archived_at,
		).toBeGreaterThan(1000)
		await PUT(makeEvent({ archived: false }))
		expect(
			(
				files.session(SESSION_ID) as {
					archived_at: number | null
				}
			).archived_at,
		).toBeNull()
	})
	it("rejects non-boolean archive values with a 400", async () => {
		await expect(PUT(makeEvent({ archived: "yes" }))).rejects.toMatchObject({ status: 400 })
	})
})
it("ignores the former TTS preference while preserving metadata and listening controls", async () => {
	fixtureSessionChange(files, SESSION_ID, {
		meta: JSON.parse(JSON.stringify({ custom: { kept: true }, tts_enabled: false })),
		updated_at: 1000,
	})
	await PUT(makeEvent({ listening_mode: "wake", tts_enabled: true }))
	const restored: unknown = await (await GET(makeEvent({}))).json()
	expect(restored).toMatchObject({ listening_mode: "wake" })
	expect(restored).not.toHaveProperty("tts_enabled")
	expect(
		JSON.parse(
			(
				files.session(SESSION_ID) as {
					meta: string
				}
			).meta,
		),
	).toEqual({
		custom: { kept: true },
		tts_enabled: false,
		listening_mode: "wake",
	})
})
it("switches listening exclusively to the newly enabled chat and preserves other metadata", async () => {
	fixtureSession(files, "second", "Second", 1000, 1000, null)
	try {
		await PUT(makeEvent({ listening_mode: "wake" }))
		await PUT(makeEvent({ listening_mode: "always-on" }, "second"))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "disabled" })
		expect(await (await GET(makeEvent({}, "second"))).json()).toMatchObject({ listening_mode: "always-on" })
		await PUT(makeEvent({ listening_mode: "disabled" }))
		expect(await (await GET(makeEvent({}, "second"))).json()).toMatchObject({ listening_mode: "always-on" })
		expect(voice.settings.wakeWord.enabled).toBe(false)
	} finally {
		files.delete("second")
	}
})
it("does not expose or disable another user's listener", async () => {
	voice.settings.wakeWord = {
		enabled: true,
		phrase: "Clara",
		sessionId: SESSION_ID,
		threshold: 0.1,
		userId: "other",
		mode: "always-on",
	}
	expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "disabled" })
	await PUT(makeEvent({ listening_mode: "disabled" }))
	expect(voice.settings.wakeWord).toMatchObject({ enabled: true, userId: "other" })
})
it("archiving or deleting the listening chat disables capture and unarchiving does not silently restart it", async () => {
	await PUT(makeEvent({ listening_mode: "always-on" }))
	await PUT(makeEvent({ archived: true }))
	expect(voice.settings.wakeWord.enabled).toBe(false)
	await expect(PUT(makeEvent({ listening_mode: "wake" }))).rejects.toMatchObject({ status: 400 })
	await PUT(makeEvent({ archived: false }))
	expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "disabled" })
	await PUT(makeEvent({ listening_mode: "wake" }))
	await DELETE(makeEvent({}))
	expect(voice.settings.wakeWord.enabled).toBe(false)
})
it.each([{ listening_mode: "other" }, { listening_mode: true }, { listening_mode: null }])(
	"rejects malformed voice settings: %j",
	async (body) => {
		await expect(PUT(makeEvent(body))).rejects.toMatchObject({ status: 400 })
	},
)
it("requires unlocking before changing voice controls and hides private chat voice preferences", async () => {
	const { markSessionPrivate, unlockSession } = await import("$lib/server/chat/privacy")
	await PUT(makeEvent({ listening_mode: "wake" }))
	markSessionPrivate(SESSION_ID, "test-password")
	expect(await (await GET(makeEvent({}))).json()).toMatchObject({
		locked: true,
		listening_mode: "disabled",
	})
	await expect(PUT(makeEvent({ listening_mode: "always-on" }))).rejects.toMatchObject({ status: 423 })
	await expect(PUT(makeEvent({ advanced_tools_enabled: true }))).rejects.toMatchObject({ status: 423 })
	await expect(PUT(makeEvent({ chat_brain: "subconscious" }))).rejects.toMatchObject({ status: 423 })
	expect(unlockSession(SESSION_ID, "test-password")).toBe("ok")
	expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "wake" })
})
it("keeps saved listening focus when the native transfer fails before publication", async () => {
	fixtureSession(files, "switch-failure", "Second", 1000, 1000, null)
	await PUT(makeEvent({ listening_mode: "wake" }))
	const query = bridge.conversationQuery
	const reject = vi.spyOn(bridge, "conversationQuery").mockImplementation((request) => {
		if (
			request.op === "autonomy" &&
			request.action === "mutation" &&
			request.command === "session-update" &&
			request.sessionId === "switch-failure"
		)
			throw new Error("fixture write failure")
		return query(request)
	})
	try {
		await expect(PUT(makeEvent({ listening_mode: "always-on" }, "switch-failure"))).rejects.toThrow(
			"fixture write failure",
		)
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "wake" })
		expect(await (await GET(makeEvent({}, "switch-failure"))).json()).toMatchObject({ listening_mode: "disabled" })
	} finally {
		reject.mockRestore()
		files.delete("switch-failure")
	}
})
