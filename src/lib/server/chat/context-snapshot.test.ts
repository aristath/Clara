import { modelTestClient } from "../llm/http-test-support"
import { readFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { ChatContextSnapshot } from "../../../../apps/clara-ui/src/browser/index.js"
import { saveContextSnapshot, readContextSnapshot, removeContextSnapshot } from "./context-snapshot"
import { testChatFiles, fixtureMessage, fixtureSession } from "./file-test-support"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"

const snapshot = (): ChatContextSnapshot => ({
	source: "sent",
	capturedAt: 100,
	runId: "run",
	requestIndex: 1,
	request: {
		model: "model",
		messages: [
			{ role: "system", content: "SOUL\n<fixture>\nPresence" },
			{ role: "user", content: "[COMPACTED]\nGist" },
		],
		tools: [],
	},
})

it("stores the complete latest request privately, survives a new store instance, and leaves the archive unchanged", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Original words")
	const archive = readFileSync(files.path("chat"), "utf8")
	const full = snapshot()
	full.request.messages.push({ role: "tool", content: "detail ".repeat(100000) })
	saveContextSnapshot(files.directory, "chat", full)
	expect(readContextSnapshot(files.directory, "chat")).toEqual(full)
	expect(existsSync(join(files.directory, ".context"))).toBe(false)
	expect(readFileSync(files.path("chat"), "utf8")).toBe(archive)
	const latest = { ...snapshot(), requestIndex: 2 }
	saveContextSnapshot(files.directory, "chat", latest)
	expect(readContextSnapshot(files.directory, "chat")).toEqual(latest)
})

it.each(["edit", "delete-message", "clear", "delete-chat"])(
	"removes a historical context snapshot after %s",
	(action) => {
		const files = testChatFiles()
		fixtureSession(files, "chat")
		const id = fixtureMessage(files, "chat", "user", "Original words")
		saveContextSnapshot(files.directory, "chat", snapshot())
		if (action === "edit")
			files.updateMessage("chat", id, (m) => {
				m.content.parts = [{ type: "text", text: "Edited" }]
			})
		else if (action === "delete-message") files.deleteMessage("chat", id)
		else if (action === "clear")
			files.update("chat", (chat) => {
				chat.messages = []
			})
		else files.delete("chat")
		expect(readContextSnapshot(files.directory, "chat")).toBeNull()
	},
)

it("retains the sent request while new messages arrive and the assistant response finalizes", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	fixtureMessage(files, "chat", "user", "Original")
	saveContextSnapshot(files.directory, "chat", snapshot())
	fixtureMessage(files, "chat", "user", "Follow up")
	const id = fixtureMessage(files, "chat", "assistant", "Partial", 2, "streaming")
	files.updateMessage("chat", id, (m) => {
		m.content.parts = [{ type: "text", text: "Final answer" }]
		m.state = "final"
	})
	expect(readContextSnapshot(files.directory, "chat")).toEqual(snapshot())
	removeContextSnapshot(files.directory, "chat")
	expect(readContextSnapshot(files.directory, "chat")).toBeNull()
})

it("captures the identical normalized body sent to the provider, including rate-limit retries", async () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const sent: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
	const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
		sent.push(structuredClone(request))
		if (sent.length === 1)
			return Promise.reject(
				Object.assign(new Error("rate limited"), { status: 429, headers: { "retry-after-ms": "0" } }),
			)
		return Promise.resolve({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield { choices: [{ delta: { content: "Done" } }] }
			},
		})
	})
	const input: OpenAI.Chat.ChatCompletionCreateParamsStreaming = {
		model: "model",
		stream: true,
		messages: [
			{ role: "system", content: "SOUL\nTool instructions\nPresences" },
			{ role: "user", content: "[COMPACTED]\nGist" },
			{ role: "system", content: "Runtime checkpoint" },
		],
		tools: [{ type: "function", function: { name: "inspect", parameters: { type: "object" } } }],
	}
	const captured: unknown[] = []
	for await (const _chunk of streamLoopProtectedChatCompletion(await modelTestClient(create), input, {
		loopGuard: false,

		onRequest: (request) => {
			const requestCopy = JSON.parse(JSON.stringify(request)) as ChatContextSnapshot["request"]
			captured.push(requestCopy)
			saveContextSnapshot(files.directory, "chat", { ...snapshot(), request: requestCopy })
		},
	})) {
		/* Drain the provider response. */
	}
	expect(captured).toEqual(sent)
	expect(sent[0].messages[0].content).toBe("SOUL\nTool instructions\nPresences")
	expect(sent[0].messages.at(-1)).toMatchObject({ role: "system", content: "Runtime checkpoint" })
	expect(readContextSnapshot(files.directory, "chat")?.request).toEqual(sent[1])
})
