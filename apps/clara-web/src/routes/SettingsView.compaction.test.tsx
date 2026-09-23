// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Identity } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { applyContextCompactionModel, SettingsView } from "./SettingsView"

describe("SettingsView compaction model", () => {
	let view: RenderResult | null = null

	afterEach(() => {
		view?.unmount()
		view = null
		vi.restoreAllMocks()
	})

	it("loads the independent compaction model into an editable setting", async () => {
		vi.spyOn(clara.settings, "get").mockResolvedValue({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "chat-model",
			contextSize: 32_000,
			workspace: "/tmp",
			mcpServers: [],
			contextCompaction: { enabled: true, model: "summary-model" },
		})
		vi.spyOn(clara.identity, "get").mockResolvedValue({ soul: "", user: "", versions: {} } as Identity)
		vi.spyOn(clara.autonomy.heartbeat, "get").mockResolvedValue({
			content: "Check the garden.\n",
			filename: "HEARTBEAT.md",
			maxBytes: 32 * 1024,
		})
		vi.spyOn(clara.health, "get").mockResolvedValue({ llm: { models: ["chat-model", "summary-model"] } })
		vi.spyOn(clara.tools, "catalog").mockResolvedValue({ profiles: [], tools: [] })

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
			(entry) => entry.textContent === "Compaction model",
		)
		const input = (label?.htmlFor ? document.getElementById(label.htmlFor) : null) as HTMLInputElement | null
		expect(input?.value).toBe("summary-model")
		const patch = vi.fn()
		applyContextCompactionModel(patch, "chat-model")
		applyContextCompactionModel(patch, null)
		expect(patch.mock.calls).toEqual([[{ contextCompactionModel: "chat-model" }], [{ contextCompactionModel: "" }]])
	})
})
