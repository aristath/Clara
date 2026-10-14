// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { Identity, Settings } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { SettingsView } from "./SettingsView"

describe("SettingsView rolling context", () => {
	let view: RenderResult | null = null

	afterEach(() => {
		view?.unmount()
		view = null
		vi.restoreAllMocks()
	})

	it("explains rolling context and leaves legacy compaction controls out of settings", async () => {
		vi.spyOn(clara.settings, "get").mockResolvedValue({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "chat-model",
			contextSize: 32_000,
			workspace: "/tmp",
			mcpServers: [],
			contextCompaction: { enabled: true, model: "summary-model" },
		} as Settings)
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

		expect(view.container.textContent).toContain("Chats are stored as Markdown files")
		expect(view.container.textContent).not.toContain("Compaction model")
		expect(view.container.textContent).not.toContain("Automatically compact context")
	})
})
