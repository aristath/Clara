import { expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureMessage } from "./file-test-support"
import { createPersistentChatRun, finishRun, subscribeChatRun } from "./run-state"
import { streamAssistantTurn } from "./assistant-turn"
import { validateRecipe } from "../shortcodes/recipes"
import { textContent, readChatStream, type ChatStreamEvent } from "@clara/shared"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./context-budget"

it.each(["reasoning", "content", "raw-think", "budget"])(
	"recovers a real %s loop without saving or replaying failed output or duplicating actions",
	async (channel) => {
		const files = chatStore()
		const id = `loop-${channel}`
		fixtureSession(files, id)
		fixtureMessage(files, id, "user", "Original user message")
		const run = createPersistentChatRun(id)
		const liveText: string[] = []
		subscribeChatRun(run, (event) => {
			if (event?.type === "text") liveText.push(event.text)
		})
		const captured: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const client = {
			chat: {
				completions: {
					create: vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
						captured.push(structuredClone(request))
						const first = captured.length === 1
						return Promise.resolve({
							async *[Symbol.asyncIterator]() {
								await Promise.resolve()
								if (first) {
									yield {
										choices: [
											{
												index: 0,
												delta: { content: "Provisional prose <note>Accepted action</note>" },
											},
										],
									}
									if (channel === "raw-think") {
										for (const content of "<think>" + "!".repeat(30)) {
											yield { choices: [{ index: 0, delta: { content } }] }
											await new Promise((resolve) => setTimeout(resolve, 60))
										}
									} else
										yield {
											choices: [
												{
													index: 0,
													delta:
														channel === "reasoning"
															? { reasoning_content: "!".repeat(64) }
															: { content: "!".repeat(64) },
												},
											],
										}
								} else {
									yield {
										choices: [
											{ index: 0, delta: { reasoning_content: "A fresh coherent thought." } },
										],
									}
									yield {
										choices: [
											{
												index: 0,
												delta: { content: "<note>Accepted action</note>Recovered answer." },
											},
										],
									}
								}
							},
						})
					}),
				},
			},
		} as unknown as OpenAI
		const receipt: OpenAI.Chat.ChatCompletionMessageParam = {
			role: "system",
			name: "shortcode_receipt",
			content: "Accepted action completed",
		}
		const observations: OpenAI.Chat.ChatCompletionMessageParam[] = [receipt]
		if (channel === "budget")
			observations.push({
				role: "user",
				content: [{ type: "image_url", image_url: { url: "https://example.com/accepted.png" } }],
			})
		const action = vi.fn(() => Promise.resolve({ messages: observations, continue: false }))
		const recipe = validateRecipe("note", {
			description: "Note",
			has_content: true,
			show_content: false,
			props: {},
			tool_call: "presence_write",
			tool_call_args: { text: "$content" },
		})
		try {
			const result = await streamAssistantTurn({
				run,
				client,
				model: "model",
				messages: [
					{ role: "user", content: channel === "budget" ? "word ".repeat(68_000) : "Original user message" },
				],
				contextWindow: 262_144,
				tools: [],
				shortcodes: [{ recipe, revision: "v1" }],
				onShortcode: action,
				requestIndex: 1,
				tokenSeq: 0,
				signal: run.abort.signal,
			})
			void finishRun(run, "done")
			expect(action).toHaveBeenCalledOnce()
			expect(captured).toHaveLength(2)
			expect(captured[1].messages).toEqual([...captured[0].messages, ...observations])
			for (const request of captured)
				expect(estimateRequestSafetyTokens(request.messages) + request.max_tokens!).toBeLessThanOrEqual(
					262_144 - contextSafetyMargin(262_144),
				)
			if (channel === "budget") expect(captured[1].max_tokens).toBeLessThan(captured[0].max_tokens!)
			if (channel === "raw-think") expect(liveText.join("")).not.toContain("!")
			expect(result.emittedContent).toBe("<think>A fresh coherent thought.</think>Recovered answer.")
			const saved = files.messages(id)
			expect(saved.filter((message) => message.role === "user")).toHaveLength(1)
			expect(JSON.stringify(saved)).not.toContain("Provisional")
			expect(JSON.stringify(saved)).not.toContain("!!!")
			const replay: ChatStreamEvent[] = []
			subscribeChatRun(run, (event) => {
				if (event) replay.push(event)
			})
			expect(JSON.stringify(replay)).not.toContain("!!!")
			expect(JSON.stringify(replay)).not.toContain("Provisional")
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							replay.map((event, eventIndex) => JSON.stringify({ ...event, eventIndex })).join("\n") +
								"\n",
						),
					)
					controller.close()
				},
			})
			const streamed = await readChatStream(body, { initialContent: textContent("") })
			expect(JSON.stringify(streamed)).toContain("Recovered answer")
			expect(JSON.stringify(streamed)).not.toContain("Provisional")
		} finally {
			if (run.status === "running") void finishRun(run, "cancelled")
			files.delete(id)
		}
	},
)
