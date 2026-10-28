// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Identity } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"

vi.mock("../components/CodeEditor", () => ({
	CodeEditor: ({
		value,
		onChange,
		ariaLabel,
	}: {
		value: string
		onChange: (value: string) => void
		ariaLabel: string
	}) => <textarea aria-label={ariaLabel} value={value} onChange={(event) => onChange(event.currentTarget.value)} />,
}))

vi.mock("../features/automations/AutomationRulesPanel", () => ({
	AutomationRulesPanel: () => <div>Automation rules</div>,
}))

describe("SettingsView HEARTBEAT.md editor", () => {
	let view: RenderResult | null = null

	afterEach(() => {
		view?.unmount()
		view = null
		vi.restoreAllMocks()
	})

	it("loads and saves the recurring autonomy instructions with the other settings", async () => {
		mockSupportingQueries()
		vi.spyOn(clara.autonomy.heartbeat, "get").mockResolvedValue({
			content: "# Recurring\n\nCheck the garden.\n",
			filename: "HEARTBEAT.md",
			maxBytes: 64,
		})
		vi.spyOn(clara.settings, "saveDevice").mockResolvedValue({ ok: true })
		vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
		vi.spyOn(clara.identity, "save").mockResolvedValue({ ok: true, versions: {} })
		const saveHeartbeat = vi.spyOn(clara.autonomy.heartbeat, "save").mockResolvedValue({ ok: true })

		view = await renderSettings()

		const editor = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="HEARTBEAT.md"]')
		expect(editor?.value).toBe("# Recurring\n\nCheck the garden.\n")
		const refreshButton = [...view.container.querySelectorAll("button")].find(
			(button) => button.textContent === "Refresh",
		)
		act(() => refreshButton?.click())
		await flushUi()

		editTextarea(editor, "Temporary edit")
		const resetButton = [...view.container.querySelectorAll("button")].find(
			(button) => button.textContent === "Reset",
		)
		act(() => resetButton?.click())
		expect(editor?.value).toBe("# Recurring\n\nCheck the garden.\n")

		const saveButton = [...view.container.querySelectorAll("button")].find(
			(button) => button.textContent === "Save",
		)
		editTextarea(editor, "x".repeat(65))
		act(() => saveButton?.click())
		await flushUi()
		expect(view.container.textContent).toContain("HEARTBEAT.md must not exceed 64 bytes")
		expect(saveHeartbeat).not.toHaveBeenCalled()

		editTextarea(editor, "# Recurring\n\nNotice the weather.\n")
		expect(saveButton?.disabled).toBe(false)
		act(() => saveButton?.click())
		await flushUi()

		expect(saveHeartbeat).toHaveBeenCalledWith("# Recurring\n\nNotice the weather.\n")
	})

	it("keeps unrelated settings available when HEARTBEAT.md cannot be loaded", async () => {
		mockSupportingQueries()
		vi.spyOn(clara.autonomy.heartbeat, "get").mockRejectedValue(new Error("heartbeat unavailable"))

		view = await renderSettings()

		expect(view.container.textContent).toContain("Runtime, identity, memory, and tool contract.")
		expect(view.container.textContent).toContain("HEARTBEAT.md could not be loaded")
		expect(view.container.textContent).toContain("heartbeat unavailable")
		expect(view.container.textContent).toContain("Retry")
		expect(view.container.textContent).toContain("Replace with empty file")
	})
	it("keeps the acknowledged identity version when another settings save fails", async () => {
		mockSupportingQueries()
		vi.mocked(clara.identity.get).mockResolvedValue({
			soul: "Soul\n",
			user: "User\n",
			versions: { soul: 6, user: 4 },
		})
		vi.spyOn(clara.autonomy.heartbeat, "get").mockResolvedValue({
			content: "",
			filename: "HEARTBEAT.md",
			maxBytes: 32768,
		})
		const device = vi.spyOn(clara.settings, "saveDevice").mockRejectedValueOnce(new Error("Device save failed"))
		device.mockResolvedValue({ ok: true })
		vi.spyOn(clara.settings, "saveUserPreferences").mockResolvedValue({ ok: true })
		vi.spyOn(clara.autonomy.heartbeat, "save").mockResolvedValue({ ok: true })
		const identity = vi
			.spyOn(clara.identity, "save")
			.mockResolvedValueOnce({ ok: true, versions: { soul: 7 } })
			.mockResolvedValue({ ok: true, versions: { soul: 8 } })
		view = await renderSettings()
		const editor = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="SOUL"]')
		const save = [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Save")!
		editTextarea(editor, "First saved soul")
		act(() => save.click())
		await flushUi()
		expect(view.container.textContent).toContain("Device save failed")
		editTextarea(editor, "Following soul edit")
		act(() => save.click())
		await flushUi()
		expect(identity).toHaveBeenNthCalledWith(2, {
			soul: {
				modules: { "SOUL-CORE.md": "Following soul edit", "SOUL-CORE-SUBCONSCIOUS.md": "Soul\n" },
				compositions: {
					chat: ["SOUL-CORE.md"],
					subconscious: ["SOUL-CORE-SUBCONSCIOUS.md"],
					autonomy: ["SOUL-CORE-SUBCONSCIOUS.md"],
				},
			},
			expectedVersions: { soul: 7, user: 4 },
		})
	})
})

function mockSupportingQueries() {
	vi.spyOn(clara.settings, "get").mockResolvedValue({
		llmBaseUrl: "http://localhost:8080/v1",
		llmApiKey: "local",
		defaultModel: "chat-model",
		contextSize: 32_000,
		workspace: "/tmp",
		mcpServers: [],
	})
	vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "Soul\n", user: "User\n", versions: {} } as Identity)
	vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["chat-model"] } })
	vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })
}

async function renderSettings() {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const result = await renderUi(
		<QueryClientProvider client={queryClient}>
			<SettingsView />
		</QueryClientProvider>,
	)
	await flushUi()
	return result
}

function editTextarea(editor: HTMLTextAreaElement | null, value: string) {
	// React tracks controlled input values, so use the native setter before dispatching the input event.
	// eslint-disable-next-line @typescript-eslint/unbound-method
	const valueSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set
	if (!valueSetter) throw new Error("Missing textarea value setter")
	act(() => {
		valueSetter.call(editor, value)
		editor?.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

async function flushUi() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
}
