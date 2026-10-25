// @vitest-environment jsdom
import type { SessionRow } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { SessionProvider } from "../session-context"
import { Recents } from "./Recents"

const { list, create } = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }))

vi.mock("@/client", () => ({
	clara: { sessions: { list, create, update: vi.fn(), delete: vi.fn() } },
}))

function session(id: string, name: string, privacy: Partial<Pick<SessionRow, "private" | "locked">> = {}): SessionRow {
	return {
		id,
		name,
		latest_message: null,
		agent_id: null,
		private: false,
		locked: false,
		...privacy,
	} as unknown as SessionRow
}

function LocationProbe() {
	const location = useLocation()
	return <span data-testid="location">{location.pathname}</span>
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

describe("chat/Recents", () => {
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

	async function mount(onAfterSelect = vi.fn()) {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<MemoryRouter initialEntries={["/overview"]}>
					<SessionProvider>
						<Recents onAfterSelect={onAfterSelect} />
					</SessionProvider>
					<LocationProbe />
				</MemoryRouter>
			</QueryClientProvider>,
		)
		await flush()
		return onAfterSelect
	}

	it.each(["Active", "Archived"])("lists %s chats by title only", async (scope) => {
		list.mockResolvedValue([
			{ ...session("a", "Alpha"), latest_message: "Last action preview", unread: true },
			session("b", "Beta"),
		])
		await mount()
		if (scope === "Archived") {
			act(() =>
				[...view!.container.querySelectorAll<HTMLButtonElement>("button")]
					.find((button) => button.textContent === "Archived")!
					.click(),
			)
			await flush()
			expect(list).toHaveBeenCalledWith(true)
		}
		expect(view?.container.textContent).toContain("Alpha")
		expect(view!.container.querySelectorAll('[aria-label="Unread replies"]')).toHaveLength(1)
		expect(view?.container.textContent).toContain("Beta")
		expect([...view!.container.querySelectorAll(".session-row-main")].map((row) => row.textContent)).toEqual([
			"Alpha",
			"Beta",
		])
	})

	it("opens a chat: navigates to /chat and closes the drawer", async () => {
		const onAfterSelect = await mount()
		const beta = [...(view?.container.querySelectorAll("button") ?? [])].find((b) =>
			b.textContent?.includes("Beta"),
		)
		act(() => {
			beta?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await flush()
		expect(view?.container.querySelector("[data-testid='location']")?.textContent).toBe("/chat")
		expect(onAfterSelect).toHaveBeenCalledOnce()
	})

	it("asks for the password before opening a locked chat", async () => {
		list.mockResolvedValue([session("private", "0f0f", { private: true, locked: true })])
		const onAfterSelect = await mount()
		const locked = [...(view?.container.querySelectorAll("button") ?? [])].find((button) =>
			button.textContent?.includes("0f0f"),
		)
		act(() => {
			locked?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await flush()

		expect(document.body.textContent).toContain("Unlock private chat")
		expect(view?.container.querySelector("[data-testid='location']")?.textContent).toBe("/overview")
		expect(onAfterSelect).not.toHaveBeenCalled()
	})

	it("starts a new chat from the New chat button", async () => {
		const onAfterSelect = await mount()
		const button = [...(view?.container.querySelectorAll("button") ?? [])].find(
			(b) => b.textContent?.trim() === "New chat",
		)
		act(() => {
			button?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await flush()
		expect(create).toHaveBeenCalledOnce()
		expect(view?.container.querySelector("[data-testid='location']")?.textContent).toBe("/chat")
		expect(onAfterSelect).toHaveBeenCalledOnce()
	})
})
