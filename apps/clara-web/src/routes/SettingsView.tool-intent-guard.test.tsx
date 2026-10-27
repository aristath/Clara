// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeAll, expect, it, vi } from "vitest"
import { defaultToolIntentGuard, type Identity, type Settings } from "@clara/shared"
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

async function mount(tab = "Tools") {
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
	vi.spyOn(clara.autonomy.heartbeat, "get").mockResolvedValue({
		content: "",
		filename: "HEARTBEAT.md",
		maxBytes: 32768,
	})
	vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["chat"] } })
	vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
	vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
	vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
	vi.spyOn(clara.autonomy.heartbeat, "save").mockResolvedValue({ ok: true })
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

it("edits guard phrases and notice wording, saves them, and retains them after reload", async () => {
	const { save, client } = await mount()
	expect(field("User request notice").value).toBe(defaultToolIntentGuard().preTurnNotice)
	expect(field("Missing action notice").value).toBe(defaultToolIntentGuard().postTurnNotice)
	input("User request trigger phrases", "read\ninspect")
	input("Assistant action-claim phrases", "Doing it now\nI'll read")
	input("User request notice", "Use an inline element or tool if needed.\nMatched: {{matches}}")
	input("Missing action notice", "Perform the action via an inline element or tool. {{matches}}")
	const enabled = field("Enable deterministic tool-intent guard") as HTMLInputElement
	act(() => enabled.click())
	act(() => [...view!.container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	const expected = {
		enabled: false,
		preTurnPhrases: ["read", "inspect"],
		postTurnPhrases: ["Doing it now", "I'll read"],
		preTurnNotice: "Use an inline element or tool if needed.\nMatched: {{matches}}",
		postTurnNotice: "Perform the action via an inline element or tool. {{matches}}",
	}
	expect(save).toHaveBeenCalledWith(expect.objectContaining({ toolIntentGuard: expected }))
	await act(async () => {
		await client.invalidateQueries({ queryKey: ["settings"] })
	})
	await settle()
	expect(field("User request notice").value).toBe(expected.preTurnNotice)
	expect(field("Missing action notice").value).toBe(expected.postTurnNotice)
	expect(field("User request trigger phrases").value).toBe("read\ninspect")
	expect((field("Enable deterministic tool-intent guard") as HTMLInputElement).checked).toBe(false)
})
