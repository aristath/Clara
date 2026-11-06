import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import { chatTools } from "./chat"
import { ensureAutonomySession } from "../autonomy/sessions"
import { currentUserId, DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { chatStore, FileChatStore } from "../chat/file-store"
import { appendChatMessage, createChatSession, listChatSessions, loadChatMessages } from "../chat/sessions"
import { assembledContextFixture } from "../chat/context-frame-test-support"
import { createRunToolExposure } from "../chat/tool-exposure"
import { textContent } from "$lib/types/chat"

const tool = chatTools.find((tool) => tool.name === "create_chat")!
const opening = { title: "Something interesting", message: "Would you like to discuss this?" }

describe("create_chat", () => {
	it("creates a visible, durable assistant-first chat visible in the web UI", async () => {
		await runWithUserContext("proactive-user", async () => {
			const result = await tool.execute(opening, { invocationId: "opening" })
			expect(result).toMatchObject({ ok: true, data: { user_id: "proactive-user" } })
			if (typeof result === "string") throw new Error("Expected receipt")
			const id = result.data!.session_id as string
			expect(result.text).toContain("Chat saved")
			expect(listChatSessions(false)).toContainEqual(expect.objectContaining({ id, name: opening.title }))
			const files = chatStore()
			const reopened = new FileChatStore(files.directory, files.userId, false)
			expect(reopened.messages(id)).toMatchObject([
				{ role: "assistant", content: textContent(opening.message), state: "final" },
			])
			appendChatMessage(id, "user", "Yes, tell me more.")
			expect(loadChatMessages(id).map((message) => message.role)).toEqual(["assistant", "user"])
			expect(
				(await assembledContextFixture(id)).cleanMessages
					.filter((message) => message.role !== "system")
					.map((message) => message.role),
			).toEqual(["assistant", "user"])
		})
	})

	it("routes generic autonomy to the default user without copying internal history or changing its owner", async () => {
		await runWithUserContext(GLOBAL_PLAYBOOK_USER_ID, async () => {
			const internal = ensureAutonomySession("generic", GLOBAL_PLAYBOOK_USER_ID)
			appendChatMessage(internal, "assistant", "Private thoughts that stay here.")
			const result = await tool.execute(opening, { sessionId: internal, invocationId: "generic-opening" })
			if (typeof result === "string") throw new Error("Expected receipt")
			const id = result.data!.session_id as string
			expect(result.data!.user_id).toBe(DEFAULT_USER_ID)
			expect(currentUserId()).toBe(GLOBAL_PLAYBOOK_USER_ID)
			expect(chatStore().session(id)).toBeNull()
			runWithUserContext(DEFAULT_USER_ID, () => {
				expect(chatStore().messages(id)).toMatchObject([{ content: textContent(opening.message) }])
				expect(JSON.stringify(chatStore().read(id))).not.toContain("Private thoughts")
			})
		})
	})

	it("keeps another user's conversation and notification in that user's account", async () => {
		await runWithUserContext("proactive-other", async () => {
			const result = await tool.execute(opening, { invocationId: "same-id" })
			if (typeof result === "string") throw new Error("Expected receipt")
			const id = result.data!.session_id as string
			expect(result.data!.user_id).toBe("proactive-other")
			runWithUserContext(DEFAULT_USER_ID, () => expect(chatStore().session(id)).toBeNull())
		})
	})

	it("retries a committed write after a lost receipt without duplicating the chat or opener", async () => {
		await runWithUserContext("proactive-retry", async () => {
			const files = chatStore(),
				write = files.write.bind(files)
			const spy = vi.spyOn(files, "write").mockImplementationOnce((...args) => {
				write(...args)
				throw new Error("lost receipt")
			})
			try {
				expect(() => tool.execute(opening, { invocationId: "recover" })).toThrow("lost receipt")
				const [saved] = listChatSessions(false)
				const retry = await tool.execute(opening, { invocationId: "recover" })
				expect(retry).toMatchObject({ ok: true, data: { session_id: saved.id } })
				expect(await tool.execute(opening, { invocationId: "recover" })).toEqual(retry)
				expect(listChatSessions(false)).toHaveLength(1)
				expect(new FileChatStore(files.directory, files.userId, false).messages(saved.id)).toHaveLength(1)
			} finally {
				spy.mockRestore()
			}
		})
	})

	it("does not replace an existing unrelated conversation on an ID collision", () => {
		runWithUserContext("proactive-collision", () => {
			const id = `clara_${createHash("sha256")
				.update(JSON.stringify([currentUserId(), "collision"]))
				.digest("hex")
				.slice(0, 32)}`
			const original = createChatSession("Unrelated")
			const chat = chatStore().read(original.id)!
			chat.metadata.id = id
			chatStore().write(chat, true)
			expect(() => tool.execute(opening, { invocationId: "collision" })).toThrow("already in use")
			expect(chatStore().session(id)?.name).toBe("Unrelated")
		})
	})

	it.each([{ title: " " }, { message: " " }, { title: "x".repeat(161) }, { message: "x".repeat(8001) }])(
		"validates the opening before saving anything (case %#)",
		(invalid) => {
			runWithUserContext("proactive-invalid", () => {
				expect(() => tool.execute({ ...opening, ...invalid }, {})).toThrow()
				expect(listChatSessions(false)).toHaveLength(0)
			})
		},
	)

	it("is discoverable and executable with advanced tools off, while respecting the chat permission setting", async () => {
		await runWithUserContext("proactive-discovery", async () => {
			const exposure = createRunToolExposure({
				mcpLease: {
					handles: () => [],
					states: () => [],
					ensureConnected: () => Promise.resolve(null),
					release: () => Promise.resolve(),
				},
				mcpServers: [],
				permissionScope: { profile: "chat", settings: {} },
			})
			expect(
				exposure.availableDefinitions!().flatMap((d) => (d.type === "function" ? [d.function.name] : [])),
			).toContain("create_chat")
			await exposure.execute("tools_list", { group: "chat" })
			expect(
				exposure.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function.name] : [])),
			).toContain("create_chat")
			const result = await exposure.dispatch!("create_chat", opening, "dispatch-opening", {
				runId: "autonomy-run",
				workspace: "/tmp",
			})
			expect(result).toMatchObject({ ok: true, data: { user_id: "proactive-discovery" } })
			const denied = createRunToolExposure({
				mcpLease: {
					handles: () => [],
					states: () => [],
					ensureConnected: () => Promise.resolve(null),
					release: () => Promise.resolve(),
				},
				mcpServers: [],
				permissionScope: {
					profile: "chat",
					settings: {
						toolPermissions: { profiles: { chat: { default: "allow", tools: { create_chat: "deny" } } } },
					},
				},
			})
			expect(
				denied.availableDefinitions!().flatMap((d) => (d.type === "function" ? [d.function.name] : [])),
			).not.toContain("create_chat")
			await expect(denied.execute("create_chat", opening)).rejects.toThrow()
		})
	})
})
