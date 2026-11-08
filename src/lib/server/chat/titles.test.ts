import { modelTestClient } from "../llm/http-test-support"
import { testChatFiles, fixtureSession, fixtureSessionChange, fixtureMessage } from "./file-test-support"
import { describe, expect, it, vi } from "vitest"
import { serializeContent, textContent } from "$lib/types/chat"
import { repairPendingChatTitles } from "./titles"
import { generateChatTitle } from "./native-model-test-support"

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

async function completionClient(result: Promise<string> | string) {
	const create = vi.fn(() => ({
		async *[Symbol.asyncIterator]() {
			yield { choices: [{ index: 0, delta: { content: await result } }] }
		},
	}))
	return { connection: await modelTestClient(create), create }
}

describe("chat titles", () => {
	it("gives the chat an immediate subject-based name after its first user message", () => {
		const store = testChatFiles()
		fixtureSession(store, "chat-1", "New chat", 1, 1, null)
		fixtureSessionChange(store, "chat-1", { name_source: "pending" })

		store.appendMessage("chat-1", "user", "Investigate the Android notification delivery delay", {
			fallbackTitle: true,
		})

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
		repairPendingChatTitles(store)
		const client = await completionClient("Naxos Three-Day Trip Planning")

		const title = await generateChatTitle({
			store,
			sessionId: "chat-1",
			client: client.connection,
			model: "local-model",
		})

		expect(title).toBe("Naxos Three-Day Trip Planning")
		expect(store.session("chat-1")).toMatchObject({
			name: "Naxos Three-Day Trip Planning",
			name_source: "generated",
		})
		expect(client.create).toHaveBeenCalledWith(
			expect.objectContaining({ chat_template_kwargs: { enable_thinking: false } }),
			expect.any(Object),
		)
	})

	it("never overwrites a manual rename made while generation is running", async () => {
		const store = openingConversation()
		repairPendingChatTitles(store)
		let resolve!: (title: string) => void
		const pendingTitle = new Promise<string>((done) => {
			resolve = done
		})

		const client = await completionClient(pendingTitle)
		const generation = generateChatTitle({
			store,
			sessionId: "chat-1",
			client: client.connection,
			model: "local-model",
		})
		await vi.waitFor(() => expect(client.create).toHaveBeenCalledOnce())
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
		repairPendingChatTitles(store)
		const client = await completionClient("Kitchen Renovation Budget")

		expect(
			await generateChatTitle({ store, sessionId: "chat-1", client: client.connection, model: "local-model" }),
		).toBeNull()
		expect(client.create).not.toHaveBeenCalled()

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

		expect(
			await generateChatTitle({ store, sessionId: "chat-1", client: client.connection, model: "local-model" }),
		).toBe("Kitchen Renovation Budget")
		expect(store.session("chat-1")).toMatchObject({
			name: "Kitchen Renovation Budget",
			name_source: "generated",
		})
	})

	it("normalizes model formatting and keeps fallback titles compact", async () => {
		const store = testChatFiles()
		fixtureSession(store, "chat-1", "New chat")
		fixtureSessionChange(store, "chat-1", { name_source: "pending" })
		store.appendMessage("chat-1", "user", "A very long request ".repeat(10), { fallbackTitle: true })
		expect(store.session("chat-1")!.name.length).toBeLessThanOrEqual(72)
		expect(
			await generateChatTitle({
				store,
				sessionId: "chat-1",
				model: "fixture",
				client: (await completionClient('### Chat title: "Android Notification Reliability"')).connection,
			}),
		).toBe("Android Notification Reliability")
	})
})
