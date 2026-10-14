// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { Identity } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"

let view: RenderResult | undefined

afterEach(() => {
	view?.unmount()
	vi.restoreAllMocks()
})

it("edits comma-separated model effort names and saves the normalized list and default", async () => {
	vi.spyOn(clara.settings, "get").mockResolvedValue({
		llmBaseUrl: "http://localhost/v1",
		llmApiKey: "local",
		defaultModel: "model",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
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
	vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
	vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
	vi.spyOn(clara.autonomy.heartbeat, "save").mockResolvedValue({ ok: true })
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={queryClient}>
			<SettingsView />
		</QueryClientProvider>,
	)
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	const label = [...view.container.querySelectorAll("label")].find(
		(entry) => entry.textContent === "Reasoning levels",
	)!
	const input = document.getElementById(label.htmlFor) as HTMLInputElement
	expect(input.value).toBe("low, medium, xhigh")
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!
	act(() => {
		setter.call(input, " quick, deep, quick, ")
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
	const saveButton = [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Save")!
	act(() => saveButton.click())
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10))
	})
	expect(save).toHaveBeenCalledWith(
		expect.objectContaining({ reasoningLevels: ["quick", "deep"], defaultReasoningEffort: "quick" }),
	)
})
