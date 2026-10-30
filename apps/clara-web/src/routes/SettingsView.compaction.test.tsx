// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { DEFAULT_CHAT_COMPACTION, type Identity, type Settings } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"

let view: RenderResult | undefined
beforeAll(() => {
	HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => {
	view?.unmount()
	vi.restoreAllMocks()
})
const settle = () =>
	act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 15))
	})

async function mount(tab = "Compaction") {
	const settings: Settings = {
		llmBaseUrl: "http://router/v1",
		llmApiKey: "local",
		defaultModel: "chat",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
	}
	vi.spyOn(clara.settings, "get").mockImplementation(() => Promise.resolve(settings))
	vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "", user: "", versions: {} } as Identity)
	vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["chat"] } })
	vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
	vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
	vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
	const save = vi.spyOn(clara.settings, "saveDevice").mockImplementation((value) => {
		Object.assign(settings, value)
		return Promise.resolve({ ok: true })
	})
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<SettingsView />
		</QueryClientProvider>,
	)
	await settle()
	act(() => {
		;[...view!.container.querySelectorAll('[role="tab"]')]
			.find((t) => t.textContent === tab)!
			.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await settle()
	return { save, client }
}

function field(label: string) {
	const element = [...view!.container.querySelectorAll("label")].find((l) => l.textContent === label)!
	return document.getElementById(element.htmlFor) as HTMLInputElement | HTMLTextAreaElement
}
function input(label: string, value: string) {
	const element = field(label)
	const prototype =
		element instanceof HTMLTextAreaElement
			? window.HTMLTextAreaElement.prototype
			: window.HTMLInputElement.prototype
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!
	act(() => {
		setter.call(element, value)
		element.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

it("edits and saves all three controls, selects an unloaded router model and retains edits after reload", async () => {
	vi.spyOn(clara.settings, "compactionModels").mockResolvedValue({
		models: [
			{ id: "subconcious", name: "subconcious → gemma-cpu" },
			{ id: "other-cpu", name: "Other CPU model" },
		],
	})
	const { save, client } = await mount()
	expect(field("Recent messages to keep uncompacted").value).toBe("10")
	expect(field("Compaction prompt").value).toBe(DEFAULT_CHAT_COMPACTION.prompt)
	input("Recent messages to keep uncompacted", "5")
	input("Compaction prompt", "Summarize the gist briefly.")
	act(() => field("Subconscious model").click())
	await settle()
	const option = [...document.querySelectorAll('[role="option"]')].find((o) => o.textContent === "Other CPU model")!
	expect(option).toBeTruthy()
	act(() => {
		option.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	act(() => [...view!.container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	expect(save).toHaveBeenCalledWith(
		expect.objectContaining({
			chatCompaction: { recentMessages: 5, model: "other-cpu", prompt: "Summarize the gist briefly." },
		}),
	)
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["settings"] })
	})
	await settle()
	expect(field("Recent messages to keep uncompacted").value).toBe("5")
	expect(field("Compaction prompt").value).toBe("Summarize the gist briefly.")
	expect(field("Subconscious model").value).toBe("Other CPU model")
})

it("keeps the configured model visible when router discovery fails", async () => {
	vi.spyOn(clara.settings, "compactionModels").mockRejectedValue(new Error("Router offline"))
	await mount()
	expect(view!.container.textContent).toContain("Could not load router models. Your selected model is retained.")
	expect(field("Subconscious model").value).toBe("subconcious")
})

it("saves the presence count from Identity, including zero, and retains it after reload", async () => {
	const { save, client } = await mount("Identity")
	expect(field("Presence messages in context").value).toBe("5")
	input("Presence messages in context", "0")
	act(() => [...view!.container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	expect(save).toHaveBeenCalledWith(expect.objectContaining({ presenceContextMessages: 0 }))
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["settings"] })
	})
	await settle()
	expect(field("Presence messages in context").value).toBe("0")
})

it("edits the scheduled autonomy quiet period in Automation settings", async () => {
	const { save, client } = await mount("Automation")
	expect(field("Wait after normal chats (minutes)").value).toBe("10")
	input("Wait after normal chats (minutes)", "12")
	act(() => [...view!.container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	expect(save.mock.calls.at(-1)?.[0].autonomy?.generic?.minIdleMs).toBe(720000)
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["settings"] })
	})
	await settle()
	expect(field("Wait after normal chats (minutes)").value).toBe("12")
})
