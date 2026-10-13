import { testChatFiles, fixtureSession, fixtureSessionChange, fixtureMessage } from "./file-test-support"
import type OpenAI from "openai"
import { describe, expect, it, vi } from "vitest"
import { serializeContent, textContent } from "$lib/types/chat"
import {
	assignFallbackChatTitle,
	cleanGeneratedChatTitle,
	fallbackChatTitle,
	generateChatTitle,
	repairPendingChatTitles,
	shouldWaitForChatTitle,
} from "./titles"

function openingConversation() {
	const store = testChatFiles()
	fixtureSession(store, "chat-1", "New chat", 1, 1, null)
	fixtureSessionChange(store, "chat-1", { name_source: "pending" })
	fixtureMessage(
		store,
		"chat-1",
		"user",
		serializeContent(textContent("Help me plan a quiet three-day trip to Naxos")),
		2,
	)
	fixtureMessage(
		store,
		"chat-1",
		"assistant",
		serializeContent(textContent("Let's compare villages, beaches, and ferry times.")),
		3,
	)
	return store
}

function completionClient(result: Promise<string> | string): OpenAI {
	return {
		chat: {
			completions: {
				create: vi.fn(() => ({
					async *[Symbol.asyncIterator]() {
						yield { choices: [{ index: 0, delta: { content: await result } }] }
					},
				})),
			},
		},
	} as unknown as OpenAI
}

describe("chat titles", () => {
	it("gives the chat an immediate subject-based name after its first user message", () => {
		const store = testChatFiles()
		fixtureSession(store, "chat-1", "New chat", 1, 1, null)
		fixtureSessionChange(store, "chat-1", { name_source: "pending" })

		assignFallbackChatTitle(store, "chat-1", "Investigate the Android notification delivery delay")

		expect(store.session("chat-1")).toMatchObject({
			name: "Investigate the Android notification delivery delay",
			name_source: "fallback",
		})
	})

	it("replaces old date and App chat placeholders from their actual conversations", () => {
		const store = openingConversation()
		fixtureSessionChange(store, "chat-1", { name: "App chat", updated_at: 1 })
		fixtureSessionChange(store, "chat-1", { name_source: "pending" })

		expect(repairPendingChatTitles(store)).toBe(1)
		expect(store.session("chat-1")).toMatchObject({
			name: "Help me plan a quiet three-day trip to Naxos",
			name_source: "fallback",
		})
	})

	it("stores a concise generated name after the opening exchange", async () => {
		const store = openingConversation()
		assignFallbackChatTitle(store, "chat-1", "Help me plan a quiet three-day trip to Naxos")
		const client = completionClient("Naxos Three-Day Trip Planning")

		const title = await generateChatTitle({
			store,
			sessionId: "chat-1",
			client,
			model: "local-model",
		})

		expect(title).toBe("Naxos Three-Day Trip Planning")
		expect(store.session("chat-1")).toMatchObject({
			name: "Naxos Three-Day Trip Planning",
			name_source: "generated",
		})
		// eslint-disable-next-line @typescript-eslint/unbound-method -- OpenAI method is a Vitest mock in this test client
		expect(client.chat.completions.create).toHaveBeenCalledWith(
			expect.objectContaining({ chat_template_kwargs: { enable_thinking: false } }),
			expect.any(Object),
		)
	})

	it("never overwrites a manual rename made while generation is running", async () => {
		const store = openingConversation()
		assignFallbackChatTitle(store, "chat-1", "Help me plan a quiet three-day trip to Naxos")
		let resolve!: (title: string) => void
		const pendingTitle = new Promise<string>((done) => {
			resolve = done
		})

		const generation = generateChatTitle({
			store,
			sessionId: "chat-1",
			client: completionClient(pendingTitle),
			model: "local-model",
		})
		await vi.waitFor(() => expect(resolve).toBeTypeOf("function"))
		fixtureSessionChange(store, "chat-1", { name: "My Naxos holiday", name_source: "manual", updated_at: 4 })
		resolve("Naxos Three-Day Trip Planning")

		expect(await generation).toBeNull()
		expect(store.session("chat-1")).toMatchObject({
			name: "My Naxos holiday",
			name_source: "manual",
		})
	})

	it("waits for an actual subject when a chat begins with only a greeting", async () => {
		const store = testChatFiles()
		fixtureSession(store, "chat-1", "New chat", 1, 1, null)
		fixtureSessionChange(store, "chat-1", { name_source: "pending" })
		fixtureMessage(store, "chat-1", "user", serializeContent(textContent("Hey Clara!")), 2)
		fixtureMessage(store, "chat-1", "assistant", serializeContent(textContent("Hey! What's up?")), 3)
		assignFallbackChatTitle(store, "chat-1", "Hey Clara!")
		const client = completionClient("Kitchen Renovation Budget")

		expect(await generateChatTitle({ store, sessionId: "chat-1", client, model: "local-model" })).toBeNull()
		// eslint-disable-next-line @typescript-eslint/unbound-method -- OpenAI method is a Vitest mock in this test client
		expect(client.chat.completions.create).not.toHaveBeenCalled()

		fixtureMessage(
			store,
			"chat-1",
			"user",
			serializeContent(textContent("I need to set a budget for the kitchen renovation")),
			4,
		)
		fixtureMessage(
			store,
			"chat-1",
			"assistant",
			serializeContent(textContent("Let's break down materials and labour.")),
			5,
		)

		expect(await generateChatTitle({ store, sessionId: "chat-1", client, model: "local-model" })).toBe(
			"Kitchen Renovation Budget",
		)
		expect(store.session("chat-1")).toMatchObject({
			name: "Kitchen Renovation Budget",
			name_source: "generated",
		})
	})

	it("normalizes model formatting and keeps fallback titles compact", () => {
		expect(cleanGeneratedChatTitle('### Chat title: "Android Notification Reliability"')).toBe(
			"Android Notification Reliability",
		)
		expect(fallbackChatTitle("A very long request ".repeat(10)).length).toBeLessThanOrEqual(72)
		expect(shouldWaitForChatTitle("Good morning! ")).toBe(true)
		expect(shouldWaitForChatTitle("Good morning, review my calendar")).toBe(false)
	})
})
