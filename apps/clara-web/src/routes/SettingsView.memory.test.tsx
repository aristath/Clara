// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { Identity, Settings } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"

let view: RenderResult | undefined

afterEach(() => {
	view?.unmount()
	vi.restoreAllMocks()
})

it.each([undefined, "mem0", "markdown"] as const)(
	"preserves backend %s until Markdown is explicitly selected, without discarding scope or legacy settings",
	async (backend) => {
		const settings: Settings = {
			llmBaseUrl: "http://localhost/v1",
			llmApiKey: "local",
			defaultModel: "model",
			mcpServers: [],
			contextSize: 0,
			workspace: "/tmp",
			memoryStore: {
				backend,
				mem0: {
					userId: "test-scope",
					collectionName: "test-collection",
					embeddingModel: "test-embedding",
					vectorStoreProvider: "pgvector",
					vectorStoreConfig: { host: "old-host", custom: "preserved" },
				},
			},
		}
		vi.spyOn(clara.settings, "get").mockResolvedValue(settings)
		vi.spyOn(clara.memory, "configuration").mockResolvedValue({
			collections: { normal: "/data/ordinary/records" },
			consolidationPrompt: "Default comparison instruction.",
			defaults: {
				scope: "inherited-user",
				collection: "inherited-collection",
				embedding: { model: "inherited-model", baseUrl: "http://embed/v1", dimensions: 768 },
			},
		})
		vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "", user: "", versions: {} } as Identity)
		vi.spyOn(clara.autonomy.heartbeat, "get").mockResolvedValue({
			content: "",
			filename: "HEARTBEAT.md",
			maxBytes: 32768,
		})
		vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["model"] } })
		vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
		const save = vi.spyOn(clara.settings, "saveDevice").mockResolvedValue({ ok: true })
		const savePreferences = vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
		vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
		vi.spyOn(clara.autonomy.heartbeat, "save").mockResolvedValue({ ok: true })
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
		const selector = view.container.querySelector<HTMLSelectElement>("select")!
		expect(selector.value).toBe(backend === "markdown" ? "markdown" : "")
		expect([...selector.options].some((option) => option.value === "mem0")).toBe(false)
		expect(view.container.textContent?.includes("Memory storage is unavailable")).toBe(backend !== "markdown")
		const promptLabel = [...view.container.querySelectorAll("label")].find(
			(l) => l.textContent === "Consolidation prompt",
		)!
		const prompt = document.getElementById(promptLabel.htmlFor) as HTMLTextAreaElement
		expect(prompt.value).toBe("Default comparison instruction.")
		const saveButton = [...view.container.querySelectorAll("button")].find(
			(button) => button.textContent === "Save",
		)!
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

		act(() => {
			selector.value = "markdown"
			selector.dispatchEvent(new Event("change", { bubbles: true }))
		})
		expect(view.container.textContent).not.toContain("Memory storage is unavailable")
		expect(view.container.textContent).not.toContain("PGVector")
		editWorkspace(view.container, "/tmp/second-edit")
		act(() => saveButton.click())
		await settle()
		expect(save.mock.calls.at(-1)?.[0].memoryStore).toMatchObject({
			backend: "markdown",
			mem0: {
				userId: "test-scope",
				collectionName: "test-collection",
				embeddingModel: "test-embedding",
				vectorStoreConfig: { host: "old-host", custom: "preserved" },
			},
		})
		// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
		const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
		act(() => {
			setter.call(prompt, "Preserve every feeling and uncertainty.")
			prompt.dispatchEvent(new Event("input", { bubbles: true }))
		})
		editWorkspace(view.container, "/tmp/prompt-edit")
		act(() => saveButton.click())
		await settle()
		expect(save.mock.calls.at(-1)?.[0].memoryStore?.consolidationPrompt).toBe(
			"Preserve every feeling and uncertainty.",
		)
		const reset = [...view.container.querySelectorAll("button")].find(
			(b) => b.textContent === "Use default consolidation prompt",
		)!
		act(() => reset.click())
		editWorkspace(view.container, "/tmp/prompt-reset")
		act(() => saveButton.click())
		await settle()
		expect(save.mock.calls.at(-1)?.[0].memoryStore).not.toHaveProperty("consolidationPrompt")
	},
)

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
