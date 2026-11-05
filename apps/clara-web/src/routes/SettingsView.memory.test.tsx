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

it("shows Songya configuration and saves automatic recall without legacy controls", async () => {
	const settings: Settings = {
		llmBaseUrl: "http://localhost/v1",
		llmApiKey: "local",
		defaultModel: "model",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
		memoryContext: { user: { limit: 2 }, assistant: { limit: 1 }, timeoutMs: 1800 },
	}
	vi.spyOn(clara.settings, "get").mockResolvedValue(settings)
	vi.spyOn(clara.memory, "configuration").mockResolvedValue({
		engine: "songya",
		store: "/data/memory",
		config: "/data/memory/config.json",
		model: "test-embedding",
		base_url: "http://embed/v1",
		incomplete: false,
		owners: ["user-1", "clara"],
	})
	vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "", user: "", versions: {} } as Identity)
	vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["model"] } })
	vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
	const save = vi.spyOn(clara.settings, "saveDevice").mockResolvedValue({ ok: true })
	vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
	vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={queryClient}>
			<SettingsView />
		</QueryClientProvider>,
	)
	await settle()
	const tab = [...view.container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
		(tab) => tab.textContent === "Memory",
	)!
	act(() => tab.click())
	await settle()
	const content = view.container.textContent ?? ""
	for (const text of ["Songya memory", "Automatic recall", "/data/memory", "test-embedding"])
		expect(content).toContain(text)
	for (const text of [
		"Markdown storage",
		"Memory processing",
		"Revision prompt",
		"Review prompt",
		"Semantic search",
		"Memory scope",
		"Memory collection",
	])
		expect(content).not.toContain(text)
	const label = [...view.container.querySelectorAll("label")].find(
		(label) => label.textContent === "Recall relevant memories automatically",
	)!
	const toggle = view.container.querySelector<HTMLInputElement>(`#${label.htmlFor}`)!
	act(() => toggle.click())
	await settle()
	const button = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent === "Save",
	)!
	act(() => button.click())
	await settle()
	expect(save.mock.calls.at(-1)?.[0]).toMatchObject({
		contextSize: 0,
		memoryContext: { enabled: false, user: { limit: 2 }, assistant: { limit: 1 }, timeoutMs: 1800 },
	})
	expect(save.mock.calls.at(-1)?.[0]).not.toHaveProperty("memoryStore")
	expect(save.mock.calls.at(-1)?.[0]).not.toHaveProperty("memoryEngine")
})
async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10))
	})
}
