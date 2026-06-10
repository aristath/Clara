// @vitest-environment jsdom
import { MantineProvider } from "@mantine/core"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// CodeMirror does not render in jsdom — stand in a plain controlled textarea.
vi.mock("./CodeEditor", () => ({
	CodeEditor: ({ value, onChange, disabled }: { value: string; onChange: (v: string) => void; disabled?: boolean }) => (
		<textarea data-testid="code" disabled={disabled} value={value} onChange={(e) => onChange(e.currentTarget.value)} />
	),
}))
vi.mock("./ScheduleEditor", () => ({ ScheduleEditor: () => <div data-testid="schedule" /> }))
vi.mock("../client", () => ({
	clara: {
		tasks: {
			listFiles: vi.fn(),
			getFile: vi.fn(),
			saveFile: vi.fn(),
			createFile: vi.fn(),
			deleteFile: vi.fn(),
			saveMeta: vi.fn(),
		},
	},
}))

import { clara } from "../client"
import { FolderFilesPane, FolderMetaForm } from "./FolderTaskEditor"

const tasks = clara.tasks as unknown as {
	listFiles: ReturnType<typeof vi.fn>
	getFile: ReturnType<typeof vi.fn>
	saveFile: ReturnType<typeof vi.fn>
	createFile: ReturnType<typeof vi.fn>
	deleteFile: ReturnType<typeof vi.fn>
	saveMeta: ReturnType<typeof vi.fn>
}

const FILES = [
	{ name: "task.json", language: "json", protected: true, source: "core", size: 10 },
	{ name: "task.js", language: "javascript", protected: true, source: "core", size: 20 },
	{ name: "step.sh", language: "shell", protected: false, source: "core", size: 5 },
	{ name: "prompt.md", language: "markdown", protected: false, source: "core", size: 8 },
]

function fileContent(name: string) {
	if (name === "task.json") {
		return { name, content: JSON.stringify({ name: "Demo", enabled: false, tags: ["CORE"] }, null, 2), language: "json", source: "core" }
	}
	return { name, content: `// ${name}\n`, language: "javascript", source: "core" }
}

let root: Root | null = null
let container: HTMLDivElement | null = null

async function flush() {
	await act(async () => {
		await new Promise((r) => setTimeout(r, 0))
	})
}

async function render(node: React.ReactNode) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	container = document.createElement("div")
	document.body.append(container)
	root = createRoot(container)
	await act(async () => {
		root!.render(
			<MantineProvider>
				<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
			</MantineProvider>,
		)
	})
	await flush()
}

function setTextareaValue(el: HTMLTextAreaElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!
	setter.call(el, value)
	el.dispatchEvent(new Event("input", { bubbles: true }))
}

function setInputValue(el: HTMLInputElement, value: string) {
	const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!
	setter.call(el, value)
	el.dispatchEvent(new Event("input", { bubbles: true }))
}

function buttonByText(text: string): HTMLButtonElement | undefined {
	return [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement | undefined
}

beforeEach(() => {
	;(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
	Object.defineProperty(window, "matchMedia", {
		writable: true,
		value: vi.fn().mockImplementation((query: string) => ({
			matches: false, media: query, onchange: null,
			addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
		})),
	})
	class RO { observe() {} unobserve() {} disconnect() {} }
	Object.defineProperty(window, "ResizeObserver", { writable: true, value: RO })
	Object.defineProperty(globalThis, "ResizeObserver", { writable: true, value: RO })
	// jsdom has no FontFaceSet; Mantine's autosize Textarea subscribes to it.
	Object.defineProperty(document, "fonts", {
		writable: true,
		value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
	})

	tasks.listFiles.mockResolvedValue(FILES)
	tasks.getFile.mockImplementation((_id: string, name: string) => Promise.resolve(fileContent(name)))
	tasks.saveFile.mockImplementation((_id: string, name: string) => Promise.resolve({ name, language: "shell", protected: false, source: "user", size: 1 }))
	tasks.createFile.mockImplementation((_id: string, name: string) => Promise.resolve({ name, language: "shell", protected: false, source: "user", size: 0 }))
	tasks.deleteFile.mockResolvedValue({ ok: true })
	tasks.saveMeta.mockResolvedValue({ id: "demo", name: "Demo", enabled: true, schedule: null, steps: [], format: "folder", markdown: "" })
})

afterEach(() => {
	act(() => root?.unmount())
	root = null
	container?.remove()
	container = null
	vi.clearAllMocks()
})

describe("FolderFilesPane", () => {
	it("lists files, defaults to task.js, and marks protected files non-deletable", async () => {
		const onDirty = vi.fn()
		await render(<FolderFilesPane taskId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)

		// All files listed.
		for (const f of FILES) expect(document.body.textContent).toContain(f.name)
		// Defaults to loading task.js.
		expect(tasks.getFile).toHaveBeenCalledWith("demo", "task.js")
		// Protected files have no delete control; step files do.
		expect(document.body.querySelector('button[aria-label="Delete step.sh"]')).toBeTruthy()
		expect(document.body.querySelector('button[aria-label="Delete task.js"]')).toBeFalsy()
		expect(onDirty).toHaveBeenLastCalledWith(false)
	})

	it("marks the active file dirty on edit and saves only that file", async () => {
		const onDirty = vi.fn()
		await render(<FolderFilesPane taskId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)

		const textarea = document.body.querySelector('[data-testid="code"]') as HTMLTextAreaElement
		await act(async () => setTextareaValue(textarea, "console.log('edited');\n"))
		await flush()

		expect(onDirty).toHaveBeenLastCalledWith(true)
		const save = buttonByText("Save")!
		expect(save.disabled).toBe(false)
		await act(async () => save.dispatchEvent(new MouseEvent("click", { bubbles: true })))
		await flush()

		expect(tasks.saveFile).toHaveBeenCalledWith("demo", "task.js", "console.log('edited');\n")
	})

	it("creates a file via the New dialog", async () => {
		vi.spyOn(window, "prompt").mockReturnValue("new-step.sh")
		await render(<FolderFilesPane taskId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)

		const newBtn = document.body.querySelector('button[aria-label="New file"]') as HTMLButtonElement
		await act(async () => newBtn.dispatchEvent(new MouseEvent("click", { bubbles: true })))
		await flush()

		expect(tasks.createFile).toHaveBeenCalledWith("demo", "new-step.sh", "")
	})

	it("deletes a step file after confirmation", async () => {
		vi.spyOn(window, "confirm").mockReturnValue(true)
		await render(<FolderFilesPane taskId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)

		const del = document.body.querySelector('button[aria-label="Delete prompt.md"]') as HTMLButtonElement
		await act(async () => del.dispatchEvent(new MouseEvent("click", { bubbles: true })))
		await flush()

		expect(tasks.deleteFile).toHaveBeenCalledWith("demo", "prompt.md")
	})
})

describe("FolderMetaForm", () => {
	it("renders task.json values, marks dirty on edit, and saves a patch", async () => {
		const onDirty = vi.fn()
		await render(<FolderMetaForm taskId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)

		expect(tasks.getFile).toHaveBeenCalledWith("demo", "task.json")
		const nameInput = document.body.querySelector("input") as HTMLInputElement
		expect(nameInput.value).toBe("Demo")
		expect(onDirty).toHaveBeenLastCalledWith(false)

		await act(async () => setInputValue(nameInput, "Demo Renamed"))
		await flush()
		expect(onDirty).toHaveBeenLastCalledWith(true)

		const save = buttonByText("Save")!
		await act(async () => save.dispatchEvent(new MouseEvent("click", { bubbles: true })))
		await flush()

		expect(tasks.saveMeta).toHaveBeenCalledTimes(1)
		expect(tasks.saveMeta.mock.calls[0][0]).toBe("demo")
		expect(tasks.saveMeta.mock.calls[0][1]).toMatchObject({ name: "Demo Renamed", enabled: false, tags: ["CORE"] })
	})
})
