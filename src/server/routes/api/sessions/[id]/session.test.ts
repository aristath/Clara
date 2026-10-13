import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"
import { errorStatus } from "@clara/shared"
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
vi.mock("$lib/server/core/users", () => ({ currentUserId: () => voice.user }))
vi.mock("$lib/server/audio/voice-listener", () => ({ configureVoiceListener: voice.configure }))
vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createSessionsDb(":memory:")
	return {
		createSessionsDb: real.createSessionsDb,
		db: handle.db,
		stmts: handle.stmts,
		getSessionsHandle: () => handle,
	}
})

let stmts: SessionStmts

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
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
	stmts.deleteSession.run(SESSION_ID)
	stmts.insertSession.run(SESSION_ID, "Test", 1000, 1000, null)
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

function expectSyncStatus(run: () => unknown, status: number): void {
	try {
		run()
		throw new Error("expected route to reject")
	} catch (error) {
		expect(errorStatus(error)).toBe(status)
	}
}

describe("session route", () => {
	it("persists a per-chat effort without changing other metadata or sessions", async () => {
		stmts.updateSessionMeta.run(JSON.stringify({ custom: "preserved" }), 1000, SESSION_ID)
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: null })
		await PUT(makeEvent({ reasoning_effort: "low" }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: "low" })
		expect(JSON.parse((stmts.getSession.get(SESSION_ID) as { meta: string }).meta)).toEqual({
			custom: "preserved",
			reasoning_effort: "low",
		})
		stmts.insertSession.run("reasoning-other", "Other", 1000, 1000, null)
		try {
			expect(await (await GET(makeEvent({}, "reasoning-other"))).json()).toMatchObject({ reasoning_effort: null })
		} finally {
			stmts.deleteSession.run("reasoning-other")
		}
		await PUT(makeEvent({ reasoning_effort: null }))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ reasoning_effort: null })
	})

	it.each(["high", "", 1, [], {}])("rejects an effort outside configured levels: %j", async (effort) => {
		await expect(PUT(makeEvent({ reasoning_effort: effort }))).rejects.toMatchObject({ status: 400 })
	})

	it("defaults advanced tools off and persists the choice only for the selected session", async () => {
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: false })
		stmts.updateSessionMeta.run(JSON.stringify({ custom: "preserved" }), 1000, SESSION_ID)
		expect(await (await PUT(makeEvent({ advanced_tools_enabled: true }))).json()).toMatchObject({
			advanced_tools_enabled: true,
		})
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: true })
		stmts.insertSession.run("advanced-other", "Other", 1000, 1000, null)
		try {
			expect(await (await GET(makeEvent({}, "advanced-other"))).json()).toMatchObject({
				advanced_tools_enabled: false,
			})
			await PUT(makeEvent({ advanced_tools_enabled: false }))
			expect(await (await GET(makeEvent({}))).json()).toMatchObject({ advanced_tools_enabled: false })
			expect(JSON.parse((stmts.getSession.get(SESSION_ID) as { meta: string }).meta)).toEqual({
				custom: "preserved",
				advanced_tools_enabled: false,
			})
		} finally {
			stmts.deleteSession.run("advanced-other")
		}
	})

	it.each(["true", 1, null])("rejects malformed advanced tools preference: %j", async (value) => {
		await expect(PUT(makeEvent({ advanced_tools_enabled: value }))).rejects.toMatchObject({ status: 400 })
	})

	it("hides disabled capabilities and revokes revealed tools when switched off, including workers", async () => {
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
		const groups = async () =>
			(
				JSON.parse(toolResultToText(await exposure.execute("capability_groups", {}))) as {
					groups: { id: string }[]
				}
			).groups.map((group) => group.id)
		expect(await groups()).not.toContain("core:shell")
		expect(await groups()).not.toContain("core:files")
		await expect(exposure.execute("run_shell", { command: "must not execute" })).rejects.toThrow(
			"requires advanced tools",
		)
		await PUT(makeEvent({ advanced_tools_enabled: true }))
		expect(await groups()).toContain("core:shell")
		expect(await groups()).toContain("core:files")
		await exposure.execute("capability_tool_reveal", { parent: "core:files", tool: "write_file" })
		expect(
			exposure.visibleTools().some((tool) => tool.type === "function" && tool.function.name === "write_file"),
		).toBe(true)
		stmts.insertSession.run("advanced-worker", "Worker", 1000, 1000, null)
		stmts.updateSessionMeta.run(
			JSON.stringify({
				system: { kind: "worker", jobId: "test-job", ownerUserId: "user-1", parentSessionId: SESSION_ID },
			}),
			1000,
			"advanced-worker",
		)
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
			expect(await groups()).not.toContain("core:files")
			await expect(
				exposure.execute("write_file", { path: "must-not-write", content: "blocked" }),
			).rejects.toThrow("requires advanced tools")
		} finally {
			stmts.deleteSession.run("advanced-worker")
		}
	})

	it("does not expose or mutate the system notification session", async () => {
		stmts.insertSession.run("system_notifications", "system_notifications", 1, 1, null)
		const event = makeEvent({ name: "changed" }, "system_notifications")

		expectSyncStatus(() => GET(event), 404)
		await expect(PUT(event)).rejects.toMatchObject({ status: 404 })
		expectSyncStatus(() => DELETE(event), 404)
		expect(stmts.getSession.get("system_notifications")).toMatchObject({ name: "system_notifications" })
		stmts.deleteSession.run("system_notifications")
	})
	it("accepts string and null agent_id values", async () => {
		await PUT(makeEvent({ agent_id: "magi" }))
		expect((stmts.getSession.get(SESSION_ID) as { agent_id: string | null }).agent_id).toBe("magi")

		await PUT(makeEvent({ agent_id: null }))
		expect((stmts.getSession.get(SESSION_ID) as { agent_id: string | null }).agent_id).toBeNull()
	})

	it("rejects non-string agent_id values with a 400", async () => {
		await expect(PUT(makeEvent({ agent_id: 123 }))).rejects.toMatchObject({ status: 400 })
	})

	it("rejects non-string name values with a 400", async () => {
		await expect(PUT(makeEvent({ name: { bad: true } }))).rejects.toMatchObject({ status: 400 })
	})

	it("trims renamed sessions before saving", async () => {
		const response = await PUT(makeEvent({ name: "  Portfolio review  " }))
		const session = (await response.json()) as { name: string }

		expect(session.name).toBe("Portfolio review")
		expect(stmts.getSession.get(SESSION_ID)).toMatchObject({ name: "Portfolio review", name_source: "manual" })
	})

	it("resets blank session names from the conversation instead of a date", async () => {
		stmts.insertMessage.run(SESSION_ID, "user", "Plan the kitchen renovation budget and timeline", 1001)

		const response = await PUT(makeEvent({ name: "   " }))
		const session = (await response.json()) as { name: string; name_source: string }

		expect(session.name).toBe("Plan the kitchen renovation budget and timeline")
		expect(session.name_source).toBe("fallback")
	})

	it("archives and unarchives a session", async () => {
		await PUT(makeEvent({ archived: true }))
		expect((stmts.getSession.get(SESSION_ID) as { archived_at: number | null }).archived_at).toBeGreaterThan(1000)

		await PUT(makeEvent({ archived: false }))
		expect((stmts.getSession.get(SESSION_ID) as { archived_at: number | null }).archived_at).toBeNull()
	})

	it("rejects non-boolean archive values with a 400", async () => {
		await expect(PUT(makeEvent({ archived: "yes" }))).rejects.toMatchObject({ status: 400 })
	})
})

it("ignores the former TTS preference while preserving metadata and listening controls", async () => {
	stmts.updateSessionMeta.run(JSON.stringify({ custom: { kept: true }, tts_enabled: false }), 1000, SESSION_ID)
	await PUT(makeEvent({ listening_mode: "wake", tts_enabled: true }))
	const restored: unknown = await (await GET(makeEvent({}))).json()
	expect(restored).toMatchObject({ listening_mode: "wake" })
	expect(restored).not.toHaveProperty("tts_enabled")
	expect(JSON.parse((stmts.getSession.get(SESSION_ID) as { meta: string }).meta)).toEqual({
		custom: { kept: true },
		tts_enabled: false,
		listening_mode: "wake",
	})
})
it("switches listening exclusively to the newly enabled chat and preserves other metadata", async () => {
	stmts.insertSession.run("second", "Second", 1000, 1000, null)
	try {
		await PUT(makeEvent({ listening_mode: "wake" }))
		await PUT(makeEvent({ listening_mode: "always-on" }, "second"))
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "disabled" })
		expect(await (await GET(makeEvent({}, "second"))).json()).toMatchObject({ listening_mode: "always-on" })
		await PUT(makeEvent({ listening_mode: "disabled" }))
		expect(await (await GET(makeEvent({}, "second"))).json()).toMatchObject({ listening_mode: "always-on" })
		expect(voice.settings.wakeWord.enabled).toBe(false)
	} finally {
		stmts.deleteSession.run("second")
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
	expect(unlockSession(SESSION_ID, "test-password")).toBe("ok")
	expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "wake" })
})

it("rolls back the old chat's listening change if enabling the new chat fails", async () => {
	const { db } = await import("$lib/server/core/user-db")
	stmts.insertSession.run("switch-failure", "Second", 1000, 1000, null)
	await PUT(makeEvent({ listening_mode: "wake" }))
	db.exec(`CREATE TEMP TRIGGER reject_voice_switch BEFORE UPDATE OF meta ON sessions
		WHEN NEW.id = 'switch-failure' BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`)
	try {
		await expect(PUT(makeEvent({ listening_mode: "always-on" }, "switch-failure"))).rejects.toThrow(
			"fixture write failure",
		)
		expect(await (await GET(makeEvent({}))).json()).toMatchObject({ listening_mode: "wake" })
		expect(await (await GET(makeEvent({}, "switch-failure"))).json()).toMatchObject({ listening_mode: "disabled" })
	} finally {
		db.exec("DROP TRIGGER reject_voice_switch")
		stmts.deleteSession.run("switch-failure")
	}
})
