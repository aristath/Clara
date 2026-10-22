import { beforeEach, expect, it } from "vitest"
import { normalizeContent } from "@clara/shared"
import { chatStore, FileChatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { startThought, returnThought, thoughtState, updateThought, innerObservations, sourcePrompt } from "./store"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import { searchPreviousChats } from "../chat/search"
import type { Settings } from "$lib/types/settings"
let messageId: number
const content = "Why does this idea feel unfinished?"
beforeEach(() => {
	for (const user of ["user-1", "clara", "other"])
		for (const row of chatStore(user).sessions()) chatStore(user).delete(row.id)
	fixtureSession(chatStore("user-1"), "source")
	fixtureSession(chatStore("other"), "source")
	chatStore("user-1").appendMessage("source", "user", normalizeContent("Private surrounding discussion must stay here."))
	messageId = chatStore("user-1").appendMessage("source", "assistant", {
		version: 1,
		parts: [{ type: "tool_call", id: "sc_one", name: "inner_thought_start", args: JSON.stringify({ content }) }],
	})!.id
})
function start() {
	return runWithUserContext("user-1", () =>
		startThought(content, { sessionId: "source", messageId, invocationId: "run:sc_one" }),
	)
}
it("also accepts an already decoded source action", () => {
	chatStore("user-1").updateMessage("source", messageId, (message) => {
		const call = message.content.parts[0]
		if (call.type === "tool_call") call.args = { content }
	})
	expect(thoughtState(start())?.status).toBe("active")
})
it.each(["{broken", "null", "[]", '"text"', '{"content":"changed thought"}'])(
	"rejects invalid or changed stored arguments: %s",
	(args) => {
		chatStore("user-1").updateMessage("source", messageId, (message) => {
			const call = message.content.parts[0]
			if (call.type === "tool_call") call.args = args
		})
		expect(start).toThrow("originating action")
		expect(chatStore("clara").sessions()).toHaveLength(0)
	},
)
it("creates one private, source-bound session per accepted action without copying the conversation", () => {
	const id = start()
	expect(start()).toBe(id)
	expect(chatStore("clara").sessions()).toHaveLength(1)
	expect(isInternalSessionMetadata(chatStore("clara").session(id)!.meta)).toBe(true)
	const saved = JSON.stringify(chatStore("clara").read(id))
	expect(saved).toContain(content)
	expect(saved).not.toContain("Private surrounding discussion")
	expect(thoughtState(id)!.source).toMatchObject({ userId: "user-1", sessionId: "source", messageId, callId: "sc_one" })
	expect(() =>
		runWithUserContext("other", () =>
			startThought(content, { sessionId: "source", messageId, invocationId: "run:sc_one" }),
		),
	).toThrow("originating action")
})
it("delivers once to the exact account/chat as a request-only observation, then archives", async () => {
	const id = start()
	returnThought(id, "A selected reflection, not the private transcript.")
	returnThought(id, "Duplicate retry must not replace the accepted contribution.")
	expect(thoughtState(id)?.status).toBe("returned")
	expect(chatStore("clara").session(id)?.archived_at).toBeTypeOf("number")
	expect(chatStore("user-1").messages("source")).toHaveLength(2)
	expect(innerObservations("source", chatStore("other"))).toEqual([])
	const observations = innerObservations("source", chatStore("user-1"))
	expect(observations).toHaveLength(1)
	expect(observations[0]).toMatchObject({ role: "system", name: "clara_inner_reflection" })
	expect(observations[0].content).toContain("A selected reflection")
	// Durable across process/store instances, without another transport log.
	const reopened = new FileChatStore(chatStore("user-1").directory, "user-1", false)
	expect(innerObservations("source", reopened)).toEqual(observations)
	expect(await runWithUserContext("clara", () => searchPreviousChats({} as Settings, "unfinished"))).toEqual(
		expect.arrayContaining([expect.objectContaining({ sessionId: id })]),
	)
})
it.each(["delete", "revert", "edit", "archive"])("does not deliver after source %s", (change) => {
	const id = start()
	const files = chatStore("user-1")
	if (change === "delete") files.delete("source")
	else
		files.update("source", (chat) => {
			if (change === "archive") chat.metadata.archived_at = Date.now()
			else if (change === "revert") chat.messages = chat.messages.filter((m) => m.id !== messageId)
			else chat.messages.find((m) => m.id === messageId)!.content = normalizeContent("Edited response")
		})
	expect(sourcePrompt(thoughtState(id)!.source)).toBeNull()
	expect(() => returnThought(id, "Must not escape")).toThrow("removed")
	expect(thoughtState(id)?.status).toBe("source_missing")
	expect(innerObservations("source", files)).toEqual([])
})
it("keeps terminated private work and sends nothing", () => {
	const id = start()
	updateThought(id, { status: "terminated" })
	expect(chatStore("clara").messages(id)).toHaveLength(1)
	expect(innerObservations("source", chatStore("user-1"))).toEqual([])
	expect(() => returnThought(id, "No")).toThrow("no longer active")
})

it("can read its bound source while the foreground response is still being written", async () => {
	const id = start()
	chatStore("user-1").updateMessage("source", messageId, (message) => {
		message.state = "streaming"
		message.content.parts.push({ type: "text", text: "SOURCE_STILL_IN_PROGRESS" })
	})
	const { innerVoiceTools } = await import("../tools/inner-voice")
	const source = innerVoiceTools.find((tool) => tool.name === "inner_thought_source")!
	const result = await runWithUserContext("clara", () =>
		source.execute({}, { profile: "inner_thought", sessionId: id }),
	)
	expect(result).toMatchObject({ ok: true, text: expect.stringContaining("SOURCE_STILL_IN_PROGRESS") as unknown })
})
