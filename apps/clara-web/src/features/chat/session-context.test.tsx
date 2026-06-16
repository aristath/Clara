// @vitest-environment jsdom
import type { SessionRow } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { SessionProvider, useSessions } from "./session-context"

const { list, create, remove } = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), remove: vi.fn() }))

vi.mock("@/client", () => ({
	clara: { sessions: { list, create, update: vi.fn(), delete: remove } },
}))

function session(id: string, name: string): SessionRow {
	return { id, name, latest_message: null, agent_id: null } as unknown as SessionRow
}

function Probe() {
	const store = useSessions()
	return (
		<div>
			<span data-testid="count">{store.sessions.length}</span>
			<span data-testid="active">{store.activeId ?? "none"}</span>
			{store.sessions.map((item) => (
				<button
					key={item.id}
					type="button"
					data-testid={`pick-${item.id}`}
					onClick={() => store.selectSession(item.id)}
				>
					{item.name}
				</button>
			))}
			<button type="button" data-testid="new" onClick={() => void store.create()}>
				new
			</button>
		</div>
	)
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20))
	})
}

describe("chat/session-context", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		window.localStorage.clear()
		list.mockResolvedValue([session("a", "Alpha"), session("b", "Beta")])
		create.mockResolvedValue(session("c", "New chat"))
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.clearAllMocks()
	})

	async function mount() {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<SessionProvider>
					<Probe />
				</SessionProvider>
			</QueryClientProvider>,
		)
		await flush()
		return view
	}

	it("defaults the active session to the first in the list", async () => {
		const v = await mount()
		expect(v.container.querySelector("[data-testid='count']")?.textContent).toBe("2")
		expect(v.container.querySelector("[data-testid='active']")?.textContent).toBe("a")
	})

	it("selects a session on demand", async () => {
		const v = await mount()
		act(() => {
			v.container
				.querySelector("[data-testid='pick-b']")
				?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		expect(v.container.querySelector("[data-testid='active']")?.textContent).toBe("b")
	})

	it("creates a session and makes it active", async () => {
		const v = await mount()
		act(() => {
			v.container.querySelector("[data-testid='new']")?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await flush()
		expect(create).toHaveBeenCalledOnce()
		expect(v.container.querySelector("[data-testid='active']")?.textContent).toBe("c")
	})
})
