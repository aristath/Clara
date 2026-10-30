// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { Identity, Settings } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"
import { memorySettingsDraft, memoryStoreFromDraft } from "./MemorySettings"

let view: RenderResult | undefined

afterEach(() => {
	view?.unmount()
	vi.restoreAllMocks()
})

it("uses Markdown without a backend selector and preserves scope and embedding settings", async () => {
	const settings: Settings = {
		llmBaseUrl: "http://localhost/v1",
		llmApiKey: "local",
		defaultModel: "model",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
		memoryStore: {
			userId: "test-scope",
			collectionName: "test-collection",
			embeddingModel: "test-embedding",
		},
	}
	vi.spyOn(clara.settings, "get").mockResolvedValue(settings)
	vi.spyOn(clara.memory, "configuration").mockResolvedValue({
		collections: { normal: "/data/ordinary/records" },
		reviewPrompt: "Default comparison instruction.",
		defaults: {
			scope: "inherited-user",
			collection: "inherited-collection",
			embedding: { model: "inherited-model", baseUrl: "http://embed/v1", dimensions: 768 },
		},
	})
	vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "", user: "", versions: {} } as Identity)
	vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["model"] } })
	vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
	const save = vi.spyOn(clara.settings, "saveDevice").mockResolvedValue({ ok: true })
	const savePreferences = vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
	vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={queryClient}>
			<SettingsView />
		</QueryClientProvider>,
	)
	await settle()
	const memoryTab = [...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
		(tab) => tab.textContent === "Memory",
	)!
	act(() => memoryTab.click())
	await settle()
	const content = view.container.textContent ?? ""
	for (const title of ["Markdown storage", "Automatic recall", "Semantic search", "/data/ordinary/records"])
		expect(content).toContain(title)
	for (const retired of [
		"Duplicate threshold",
		"PGVector",
		"Advanced vector config JSON",
		"Context Injection",
		"separate collections",
		"Legacy memories",
	])
		expect(content).not.toContain(retired)
	expect(view.container.querySelector("select")).toBeNull()
	expect(content).not.toContain("Memory backend")
	expect(content).not.toContain("Memory storage is unavailable")
	const promptLabel = [...view.container.querySelectorAll("label")].find((l) => l.textContent === "Review prompt")!
	const prompt = document.getElementById(promptLabel.htmlFor) as HTMLTextAreaElement
	expect(prompt.value).toBe("Default comparison instruction.")
	const saveButton = [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Save")!
	editWorkspace(view.container, "/tmp/first-edit")
	act(() => saveButton.click())
	await settle()
	expect(save.mock.calls[0][0].memoryStore).toEqual(settings.memoryStore)
	expect(save.mock.calls[0][0]).toMatchObject({
		contextSize: 0,
		memoryContext: { user: { limit: 3 }, assistant: { limit: 1 }, timeoutMs: 1800 },
	})
	expect(savePreferences.mock.calls[0][0]).not.toHaveProperty("memoryContext")
	expect(savePreferences.mock.calls[0][0]).not.toHaveProperty("contextSize")

	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
	act(() => {
		setter.call(prompt, "Preserve every feeling and uncertainty.")
		prompt.dispatchEvent(new Event("input", { bubbles: true }))
	})
	editWorkspace(view.container, "/tmp/prompt-edit")
	act(() => saveButton.click())
	await settle()
	expect(save.mock.calls.at(-1)?.[0].memoryStore?.reviewPrompt).toBe("Preserve every feeling and uncertainty.")
	const reset = [...view.container.querySelectorAll("button")].find(
		(b) => b.textContent === "Use default review prompt",
	)!
	act(() => reset.click())
	editWorkspace(view.container, "/tmp/prompt-reset")
	act(() => saveButton.click())
	await settle()
	expect(save.mock.calls.at(-1)?.[0].memoryStore).not.toHaveProperty("reviewPrompt")
})

async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10))
	})
}

function editWorkspace(container: HTMLElement, value: string) {
	const label = [...container.querySelectorAll("label")].find((entry) => entry.textContent === "Workspace")!
	const input = document.getElementById(label.htmlFor) as HTMLInputElement
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!
	act(() => {
		setter.call(input, value)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

it("saves organization prompts and soft targets without losing other memory settings", () => {
	const settings = { memoryStore: { embeddingModel: "BGE", organizationPrompt: "Old organizer" } } as Settings
	const draft = memorySettingsDraft(settings)
	expect(memoryStoreFromDraft(draft, settings)).toEqual(settings.memoryStore)
	draft.memoryOrganizationPrompt = "Reorganize meaningful groups"
	draft.memoryOrganizationTargetWords = 650
	draft.memoryOrganizationNeighbors = 10
	expect(memoryStoreFromDraft(draft, settings)).toEqual({
		embeddingModel: "BGE",
		organizationPrompt: "Reorganize meaningful groups",
		organizationTargetWords: 650,
		organizationNeighbors: 10,
	})
	draft.memoryOrganizationPrompt = undefined
	expect(memoryStoreFromDraft(draft, settings)).not.toHaveProperty("organizationPrompt")
})
