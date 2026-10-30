// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { Playbooks } from "./Playbooks"

vi.mock("../components/CodeEditor", () => ({ CodeEditor: () => null }))
const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo")
let view: RenderResult | undefined
let queryClient: QueryClient | undefined

afterEach(() => {
	view?.unmount()
	queryClient?.clear()
	localStorage.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
	if (originalScrollTo) Object.defineProperty(HTMLElement.prototype, "scrollTo", originalScrollTo)
	else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo")
})

async function mount(levels: string[]) {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {
				return undefined
			}
			unobserve() {
				return undefined
			}
			disconnect() {
				return undefined
			}
		},
	)
	Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() })
	vi.spyOn(clara.settings, "get").mockResolvedValue({
		llmBaseUrl: "http://unused/v1",
		llmApiKey: "local",
		mcpServers: [],
		contextSize: 0,
		workspace: "/tmp",
		defaultModel: "fixture",
		reasoningLevels: levels,
		defaultReasoningEffort: "thorough",
	})
	const playbook = {
		id: "select-images",
		name: "Select images",
		enabled: true,
		schedule: null,
		steps: [],
	}
	vi.spyOn(clara.playbooks, "list").mockResolvedValue([playbook])
	vi.spyOn(clara.playbooks, "get").mockResolvedValue(playbook)
	vi.spyOn(clara.playbooks, "listFiles").mockResolvedValue([])
	vi.spyOn(clara.playbooks, "reconnectRun").mockResolvedValue(null)
	const start = vi.spyOn(clara.playbooks, "startRun").mockImplementation(() =>
		Promise.resolve(
			new ReadableStream({
				start(controller) {
					controller.close()
				},
			}),
		),
	)
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={queryClient}>
			<Playbooks />
		</QueryClientProvider>,
	)
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 25))
	})
	return start
}

it("shows configured reasoning levels and sends the selected level when running a playbook", async () => {
	const start = await mount(["quick", "thorough"])
	const input = view!.container.querySelector<HTMLInputElement>('input[aria-label="Reasoning level"]')!
	expect(input.value).toBe("thorough")
	act(() => input.click())
	const option = [...document.querySelectorAll('[role="option"]')].find(
		(node) => node.textContent === "quick",
	) as HTMLElement
	act(() => option.click())
	const run = [...view!.container.querySelectorAll("button")].find((node) => node.textContent === "Run")!
	await act(async () => {
		run.click()
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(start).toHaveBeenCalledWith("select-images", {
		reasoning_effort: "quick",
		signal: expect.any(AbortSignal) as unknown,
	})
	expect(localStorage.getItem("clara.web.playbookReasoningEffort")).toBe("quick")
	expect(view!.container.textContent).not.toContain("Balanced")
})

it("hides the selector and omits the reasoning value when configured levels are empty", async () => {
	const start = await mount([])
	expect(view!.container.querySelector('[aria-label="Reasoning level"]')).toBeNull()
	const run = [...view!.container.querySelectorAll("button")].find((node) => node.textContent === "Run")!
	await act(async () => {
		run.click()
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(start).toHaveBeenCalledWith("select-images", {
		reasoning_effort: undefined,
		signal: expect.any(AbortSignal) as unknown,
	})
})

function setInputs(value: string) {
	const input = view!.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Run inputs"]')!
	act(() => {
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

it("sends native entities arrays and scalar controls from the run form", async () => {
	const start = await mount([])
	const inputs = {
		prompt: "Daphne and Aristeidis at the table",
		entities: ["Daphne", "Aristeidis"],
		include_audio: false,
	}
	setInputs(JSON.stringify(inputs))
	const run = [...view!.container.querySelectorAll("button")].find((node) => node.textContent === "Run")!
	await act(async () => {
		run.click()
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(start).toHaveBeenCalledWith("select-images", {
		inputs,
		reasoning_effort: undefined,
		signal: expect.any(AbortSignal) as unknown,
	})
})

it("shows invalid input without starting or stopping an existing stream", async () => {
	const start = await mount([])
	setInputs('["invalid input envelope"]')
	const run = [...view!.container.querySelectorAll("button")].find((node) => node.textContent === "Run")!
	await act(async () => {
		run.click()
		await new Promise((resolve) => setTimeout(resolve, 0))
	})
	expect(start).not.toHaveBeenCalled()
	expect(view!.container.textContent).toContain("inputs must be an object")
})
