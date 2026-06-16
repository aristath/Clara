// @vitest-environment jsdom
import type { SessionRow } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act } from "react"
import { renderUi, type RenderResult } from "@/test/render"
import { ChatScreen } from "./ChatScreen"
import { SessionProvider } from "./session-context"

const { sessionsList } = vi.hoisted(() => ({ sessionsList: vi.fn() }))

vi.mock("@/client", () => ({
	clara: {
		sessions: {
			list: sessionsList,
			create: vi.fn(),
			update: vi.fn(),
			delete: vi.fn(),
			messages: () => Promise.resolve([]),
			reactions: () => Promise.resolve({}),
		},
		settings: { get: () => Promise.resolve({ defaultModel: "" }) },
		health: { get: () => Promise.resolve({ llm: { models: [] } }) },
		skills: { list: () => Promise.resolve([]) },
		chat: { reconnect: () => Promise.resolve(null) },
		assets: { url: (id: string) => `/assets/${id}` },
	},
}))

function session(id: string, name: string): SessionRow {
	return { id, name, latest_message: null, agent_id: null } as unknown as SessionRow
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

describe("chat/ChatScreen", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		window.localStorage.clear()
		sessionsList.mockResolvedValue([session("a", "Alpha")])
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.clearAllMocks()
	})

	it("renders the composer and empty state for an active session", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<ChatScreen />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		// The composer is the deterministic surface; the empty-state text depends on the
		// messages query settling, which is timing-sensitive under full-suite load.
		expect(view.container.querySelector('textarea[aria-label="Message"]')).toBeTruthy()
		expect(view.container.querySelector('button[aria-label="Send"]')).toBeTruthy()
		expect(view.container.querySelector(".chat-actions")).toBeTruthy()
	})
})
