// @vitest-environment jsdom
import { MantineProvider } from "@mantine/core"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { MemoryRouter, useLocation } from "react-router"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { App } from "./App"
import { setSettingsDirty } from "./dirty-state"

vi.mock("./components/ProfileSwitcher", () => ({
	ProfileSwitcher: () => <span>profile</span>,
}))
vi.mock("./routes/Chat", () => ({ Chat: () => <span>Chat</span> }))
vi.mock("./routes/Artifacts", () => ({ Artifacts: () => <span>Artifacts</span> }))
vi.mock("./routes/Avatar", () => ({ Avatar: () => <span>Avatar</span> }))
vi.mock("./routes/Diagnostics", () => ({ Diagnostics: () => <span>Diagnostics</span> }))
vi.mock("./routes/Overview", () => ({ Overview: () => <span>Overview</span> }))
vi.mock("./routes/Tasks", () => ({ Tasks: () => <span>Tasks</span> }))
vi.mock("./routes/Runs", () => ({ Runs: () => <span>Runs</span> }))
vi.mock("./routes/SettingsView", () => ({ SettingsView: () => <span>SettingsView</span> }))
vi.mock("./routes/Profile", () => ({ Profile: () => <span>Profile</span> }))
vi.mock("./routes/FilesView", () => ({ FilesView: () => <span>FilesView</span> }))
vi.mock("./routes/MemoryView", () => ({ MemoryView: () => <span>MemoryView</span> }))
vi.mock("./routes/Skills", () => ({ Skills: () => <span>Skills</span> }))

function LocationProbe() {
	const location = useLocation()
	return <span data-testid="location">{location.pathname}</span>
}

async function renderApp(container: HTMLDivElement, initialEntry: string) {
	const root = createRoot(container)
	await act(async () => {
		root.render(
			<MantineProvider>
				<MemoryRouter initialEntries={[initialEntry]}>
					<App />
					<LocationProbe />
				</MemoryRouter>
			</MantineProvider>,
		)
	})
	await act(async () => {
		await Promise.resolve()
		await Promise.resolve()
	})
	return root
}

describe("App navigation", () => {
	let root: Root | null = null
	let container: HTMLDivElement | null = null

	beforeEach(() => {
		;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			value: vi.fn().mockImplementation((query: string) => ({
				matches: false,
				media: query,
				onchange: null,
				addListener: vi.fn(),
				removeListener: vi.fn(),
				addEventListener: vi.fn(),
				removeEventListener: vi.fn(),
				dispatchEvent: vi.fn(),
			})),
		})
		class TestResizeObserver {
			observe() {}
			unobserve() {}
			disconnect() {}
		}
		Object.defineProperty(window, "ResizeObserver", { writable: true, value: TestResizeObserver })
		Object.defineProperty(globalThis, "ResizeObserver", { writable: true, value: TestResizeObserver })
	})

	afterEach(() => {
		act(() => root?.unmount())
		root = null
		container?.remove()
		container = null
		setSettingsDirty(false)
		vi.restoreAllMocks()
	})

	it("does not leave settings when dirty settings are rejected", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(false)
		setSettingsDirty(true)
		container = document.createElement("div")
		document.body.append(container)
		root = await renderApp(container, "/settings")

		const chatButton = [...container.querySelectorAll("a,button,[role='button']")]
			.find((button) => button.textContent?.includes("Chat"))
		expect(chatButton).toBeTruthy()

		await act(async () => {
			chatButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})

		expect(window.confirm).toHaveBeenCalled()
		expect(container.querySelector("[data-testid='location']")?.textContent).toBe("/settings")
	})

	it("keeps advanced routes behind the advanced sidebar group", async () => {
		container = document.createElement("div")
		document.body.append(container)
		root = await renderApp(container, "/overview")

		expect(container.textContent).toContain("Advanced")
		expect(container.textContent).not.toContain("Tasks")

		const advancedButton = [...container.querySelectorAll("a,button,[role='button']")]
			.find((button) => button.textContent?.includes("Advanced"))
		expect(advancedButton).toBeTruthy()

		await act(async () => {
			advancedButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})

		const tasksButton = [...container.querySelectorAll("a,button,[role='button']")]
			.find((button) => button.textContent?.includes("Tasks"))
		expect(tasksButton).toBeTruthy()

		await act(async () => {
			tasksButton!.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})

		expect(container.querySelector("[data-testid='location']")?.textContent).toBe("/tasks")
	})
})
