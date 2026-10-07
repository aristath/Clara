import { rmSync } from "node:fs"
import { afterAll, describe, expect, it, vi } from "vitest"

const testPaths = vi.hoisted(() => ({ root: `/tmp/clara-chat-bridge-${process.pid}` }))

vi.mock("$lib/server/core/paths", () => ({
	CLARA_DIR: testPaths.root,
	SHARED_DIR: `${testPaths.root}/shared`,
	USERS_DIR: `${testPaths.root}/users`,
	CLARA_SCOPE_ID: "clara",
	GLOBAL_TASK_USER_ID: "clara",
	SHARED_MEMORY_USER_ID: "clara",
}))

import { dispatchPipeWrite } from "./bridge"
import { createChatSession, getPublicChatSession } from "$lib/server/chat/sessions"
import { createPersistentChatRun } from "$lib/server/chat/runner"
import { finishRun } from "$lib/server/chat/run-state"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { runWithUserContext } from "$lib/server/core/users"

const USER = "chat-bridge-user"

afterAll(() => {
	getSessionsHandle(USER).db.close()
	rmSync(testPaths.root, { recursive: true, force: true })
})

describe("Android chat write acknowledgements", () => {
	it("persists Android chat voice settings through the same validation as the web API", async () => {
		const session = runWithUserContext(USER, () => createChatSession("Voice settings"))
		const result = await dispatchPipeWrite(
			USER,
			"session.voice",
			{ sessionId: session.id, tts_enabled: true, listening_mode: "disabled" },
			"voice-settings-write-0001",
		)
		expect(result.ok).toBe(true)
		expect(runWithUserContext(USER, () => getPublicChatSession(session.id))).toMatchObject({
			tts_enabled: true,
			listening_mode: "disabled",
		})
		const invalid = await dispatchPipeWrite(
			USER,
			"session.voice",
			{ sessionId: session.id, listening_mode: "invalid" },
			"voice-settings-write-0002",
		)
		expect(invalid.ok).toBe(false)
		expect(runWithUserContext(USER, () => getPublicChatSession(session.id))).toMatchObject({
			tts_enabled: true,
			listening_mode: "disabled",
		})
	})
	it("returns canonical session run and message ids for a steer", async () => {
		const { sessionId, run } = runWithUserContext(USER, () => {
			const session = createChatSession("Steer test")
			return { sessionId: session.id, run: createPersistentChatRun(session.id) }
		})

		try {
			const result = await dispatchPipeWrite(
				USER,
				"chat.steer",
				{ sessionId, content: "continue" },
				"steer-ack-canonical-0001",
			)

			expect(result).toMatchObject({
				ok: true,
				ref: { sessionId, runId: run.id, assistantMessageId: run.assistantMessageId },
			})
			expect(typeof result.ref?.messageId).toBe("number")
			expect(typeof result.ref?.userMessageId).toBe("number")
			expect(result.ref?.userMessageId).toBe(result.ref?.messageId)
		} finally {
			runWithUserContext(USER, () => finishRun(run, "cancelled"))
		}
	})
})
