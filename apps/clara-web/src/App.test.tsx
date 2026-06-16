// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { App } from "./App"
import { setSettingsDirty } from "./dirty-state"

vi.mock("@/client", () => ({
	clara: { sessions: { list: () => Promise.resolve([]), create: vi.fn(), update: vi.fn(), delete: vi.fn() } },
}))
vi.mock("./components/ProfileSwitcher", () => ({ ProfileSwitcher: () => <span>profile</span> }))
vi.mock("./routes/Chat", () => ({ Chat: () => <span>Chat screen</span> }))
vi.mock("./routes/Artifacts", () => ({ Artifacts: () => <span>Artifacts</span> }))
vi.mock("./routes/Avatar", () => ({ Avatar: () => <span>Avatar</span> }))
vi.mock("./routes/Diagnostics", () => ({ Diagnostics: () => <span>Diagnostics</span> }))
vi.mock("./routes/Overview", () => ({ Overview: () => <span>Overview</span> }))
vi.mock("./routes/Tasks", () => ({ Tasks: () => <span>Tasks screen</span> }))
vi.mock("./routes/Runs", () => ({ Runs: () => <span>Runs</span> }))
vi.mock("./routes/SettingsView", () => ({ SettingsView: () => <span>SettingsView</span> }))
vi.mock("./routes/Profile", () => ({ Profile: () => <span>Profile</span> }))
vi.mock("./routes/FilesView", () => ({ FilesView: () => <span>FilesView</span> }))
vi.mock("./routes/MemoryView", () => ({ MemoryView: () => <span>MemoryView</span> }))
vi.mock("./routes/CalendarView", () => ({ CalendarView: () => <span>Calendar screen</span> }))
vi.mock("./routes/TodosView", () => ({ TodosView: () => <span>Todos screen</span> }))
vi.mock("./routes/Skills", () => ({ Skills: () => <span>Skills</span> }))

function LocationProbe() {
	const location = useLocation()
	return <span data-testid="location">{location.pathname}</span>
}

async function flush() {
	// Let lazy routes resolve and the drawer transition settle.
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 400))
	})
}

async function renderApp(initialEntry: string): Promise<RenderResult> {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	const view = await renderUi(
		<QueryClientProvider client={client}>
			<MemoryRouter initialEntries={[initialEntry]}>
				<App />
				<LocationProbe />
			</MemoryRouter>
		</QueryClientProvider>,
	)
	await flush()
	return view
}

function path(view: RenderResult) {
	return view.container.querySelector("[data-testid='location']")?.textContent
}

async function openNav(view: RenderResult) {
	act(() => {
		view.container
			.querySelector('button[aria-label="Open navigation"]')
			?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await flush()
}

async function tapInBody(label: string) {
	const node = [...document.body.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)
	act(() => {
		node?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await flush()
}

describe("App navigation", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		setSettingsDirty(false)
	})

	afterEach(() => {
		view?.unmount()
		view = null
		setSettingsDirty(false)
		vi.restoreAllMocks()
	})

	it("navigates to a promoted destination from the drawer", async () => {
		view = await renderApp("/chat")
		expect(view.container.textContent).toContain("Chat screen")
		await openNav(view)
		await tapInBody("Calendar")
		expect(path(view)).toBe("/calendar")
	})

	it("reaches non-promoted routes through More", async () => {
		view = await renderApp("/chat")
		await openNav(view)
		await tapInBody("More")
		expect(path(view)).toBe("/more")
		await tapInBody("Tasks")
		expect(path(view)).toBe("/tasks")
	})

	it("does not leave settings when a dirty discard is rejected", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(false)
		view = await renderApp("/settings")
		setSettingsDirty(true)
		await openNav(view)
		await tapInBody("Chat")
		expect(window.confirm).toHaveBeenCalled()
		expect(path(view)).toBe("/settings")
	})
})
