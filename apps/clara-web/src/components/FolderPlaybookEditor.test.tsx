// @vitest-environment jsdom
import { MantineProvider } from "@mantine/core"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest"

/**
 * Component tests that try to BREAK the editor: failed saves that must stay
 * dirty, drafts that must survive file switches, background refetches that must
 * not clobber in-progress edits, and query failures that must not hang the UI.
 */

vi.mock("./CodeEditor", () => ({
	CodeEditor: ({
		value,
		onChange,
		disabled,
	}: {
		value: string
		onChange: (v: string) => void
		disabled?: boolean
	}) => (
		<textarea
			data-testid="code"
			disabled={disabled}
			value={value}
			onChange={(e) => onChange(e.currentTarget.value)}
		/>
	),
}))
vi.mock("../client", () => ({
	clara: {
		playbooks: {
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
import { queryKeys } from "../query-keys"
import { FolderFilesPane, FolderMetaForm } from "./FolderPlaybookEditor"

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- vitest mock impls accept arbitrary positional args
const playbooks = clara.playbooks as unknown as Record<string, Mock<(...args: any[]) => Promise<unknown>>>

const FILES = [
	{ name: "playbook.json", language: "json", protected: true, source: "core", size: 10 },
	{ name: "playbook.js", language: "javascript", protected: true, source: "core", size: 20 },
	{ name: "step.sh", language: "shell", protected: false, source: "core", size: 5 },
	{ name: "prompt.md", language: "markdown", protected: false, source: "core", size: 8 },
]

function fileContent(name: string) {
	if (name === "playbook.json") {
		return {
			name,
			content: JSON.stringify({ name: "Demo", enabled: false, tags: ["CORE"] }, null, 2),
			language: "json",
			source: "core",
		}
	}
	return { name, content: `// ${name}\n`, language: name === "step.sh" ? "shell" : "javascript", source: "core" }
}

let root: Root | null = null
let container: HTMLDivElement | null = null
let queryClient: QueryClient

async function flush() {
	// Two macroplaybook ticks: one for the mocked request promise to resolve, a second for
	// react-query's batched notification to propagate and re-render. A single tick races
	// under full-suite load and intermittently asserts before the query data lands.
	await act(async () => {
		await new Promise((r) => setTimeout(r, 0))
		await new Promise((r) => setTimeout(r, 0))
	})
}

async function render(node: React.ReactNode) {
	queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	container = document.createElement("div")
	document.body.append(container)
	root = createRoot(container)
	// eslint-disable-next-line @typescript-eslint/await-thenable -- React act() returns a thenable at runtime that must be awaited to flush effects; @types/react types the sync-callback overload as void
	await act(() => {
		root!.render(
			<MantineProvider>
				<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>
			</MantineProvider>,
		)
	})
	await flush()
}

function codeEl(): HTMLTextAreaElement {
	return document.body.querySelector('[data-testid="code"]')!
}

function setNativeValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
	const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
	Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value)
	el.dispatchEvent(new Event("input", { bubbles: true }))
}

function buttonByText(text: string): HTMLButtonElement | undefined {
	return [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes(text))
}

function fileRow(name: string): HTMLButtonElement {
	const el = [...document.body.querySelectorAll(".folder-file-name")].find((b) => b.textContent?.trim() === name)
	if (!el) throw new Error(`file row "${name}" not found`)
	return el as HTMLButtonElement
}

async function click(el: Element) {
	act(() => {
		el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }))
	})
	await flush()
}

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
	class RO {
		observe() {
			/* no-op: ResizeObserver stub for jsdom */
		}
		unobserve() {
			/* no-op: ResizeObserver stub for jsdom */
		}
		disconnect() {
			/* no-op: ResizeObserver stub for jsdom */
		}
	}
	Object.defineProperty(window, "ResizeObserver", { writable: true, value: RO })
	Object.defineProperty(globalThis, "ResizeObserver", { writable: true, value: RO })
	Object.defineProperty(document, "fonts", {
		writable: true,
		value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
	})

	playbooks.listFiles.mockResolvedValue(FILES)
	playbooks.getFile.mockImplementation((_id: string, name: string) => Promise.resolve(fileContent(name)))
	playbooks.saveFile.mockImplementation((_id: string, name: string) =>
		Promise.resolve({ name, language: "shell", protected: false, source: "user", size: 1 }),
	)
	playbooks.createFile.mockImplementation((_id: string, name: string) =>
		Promise.resolve({ name, language: "shell", protected: false, source: "user", size: 0 }),
	)
	playbooks.deleteFile.mockResolvedValue({ ok: true })
	playbooks.saveMeta.mockResolvedValue({
		id: "demo",
		name: "Demo",
		enabled: true,
		schedule: null,
		steps: [],
		format: "folder",
		markdown: "",
	})
})

afterEach(() => {
	act(() => root?.unmount())
	root = null
	container?.remove()
	container = null
	vi.clearAllMocks()
})

describe("FolderFilesPane — failure & edge behavior", () => {
	it("lists files, defaults to playbook.js, and forbids deleting protected files", async () => {
		const onDirty = vi.fn()
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)
		expect(playbooks.getFile).toHaveBeenCalledWith("demo", "playbook.js")
		expect(document.body.querySelector('button[aria-label="Delete step.sh"]')).toBeTruthy()
		expect(document.body.querySelector('button[aria-label="Delete playbook.js"]')).toBeFalsy()
		expect(onDirty).toHaveBeenLastCalledWith(false)
	})

	it("keeps the file dirty (and notifies) when the save fails", async () => {
		const onDirty = vi.fn()
		const onNotice = vi.fn()
		playbooks.saveFile.mockRejectedValueOnce(new Error("disk full"))
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={onDirty} onNotice={onNotice} />)

		act(() => setNativeValue(codeEl(), "edited\n"))
		await flush()
		expect(onDirty).toHaveBeenLastCalledWith(true)

		await click(buttonByText("Save")!)
		expect(onNotice).toHaveBeenCalledWith("disk full")
		// Still dirty: baseline must NOT advance on a failed save.
		expect(onDirty).toHaveBeenLastCalledWith(true)
		expect(buttonByText("Save")!.disabled).toBe(false)
	})

	it("clears dirty only after a successful save", async () => {
		const onDirty = vi.fn()
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)
		act(() => setNativeValue(codeEl(), "console.log(1)\n"))
		await flush()
		await click(buttonByText("Save")!)
		expect(playbooks.saveFile).toHaveBeenCalledWith("demo", "playbook.js", "console.log(1)\n")
		expect(onDirty).toHaveBeenLastCalledWith(false)
	})

	it("preserves an unsaved draft when switching files and back", async () => {
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)
		act(() => setNativeValue(codeEl(), "EDITED playbook.js\n"))
		await flush()

		await click(fileRow("step.sh"))
		expect(codeEl().value).toBe("// step.sh\n") // step.sh loaded fresh
		await click(fileRow("playbook.js"))
		expect(codeEl().value).toBe("EDITED playbook.js\n") // edit survived the round-trip
	})

	it("surfaces a create collision without crashing", async () => {
		const onNotice = vi.fn()
		playbooks.createFile.mockRejectedValueOnce(new Error('"step.sh" already exists'))
		vi.spyOn(window, "prompt").mockReturnValue("step.sh")
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={onNotice} />)
		await click(document.body.querySelector('button[aria-label="New file"]')!)
		expect(onNotice).toHaveBeenCalledWith('"step.sh" already exists')
		expect(document.body.querySelector(".folder-file-list")).toBeTruthy() // still rendered
	})

	it("does nothing when New file is cancelled or delete is not confirmed", async () => {
		vi.spyOn(window, "prompt").mockReturnValue(null)
		vi.spyOn(window, "confirm").mockReturnValue(false)
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)
		await click(document.body.querySelector('button[aria-label="New file"]')!)
		await click(document.body.querySelector('button[aria-label="Delete step.sh"]')!)
		expect(playbooks.createFile).not.toHaveBeenCalled()
		expect(playbooks.deleteFile).not.toHaveBeenCalled()
	})

	it("shows an error (not a blank editor) when a file fails to load", async () => {
		playbooks.getFile.mockRejectedValue(new Error("read failed"))
		await render(<FolderFilesPane playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)
		// The file query is gated behind the effect that picks an active file, so the
		// rejection settles a tick after the initial render.
		await flush()
		expect(document.body.textContent).toContain("read failed")
	})
})

describe("FolderMetaForm — failure & edge behavior", () => {
	it("renders values, marks dirty on edit, and saves a patch", async () => {
		const onDirty = vi.fn()
		await render(<FolderMetaForm playbookId="demo" disabled={false} onDirtyChange={onDirty} onNotice={vi.fn()} />)
		const name = document.body.querySelector("input")!
		expect(name.value).toBe("Demo")

		act(() => setNativeValue(name, "Renamed"))
		await flush()
		expect(onDirty).toHaveBeenLastCalledWith(true)

		await click(buttonByText("Save")!)
		expect(playbooks.saveMeta.mock.calls[0][1]).toMatchObject({ name: "Renamed", tags: ["CORE"] })
		expect(onDirty).toHaveBeenLastCalledWith(false)
	})

	it("does NOT clobber an in-progress edit when a background refetch lands", async () => {
		await render(<FolderMetaForm playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)
		const name = document.body.querySelector("input")!
		act(() => setNativeValue(name, "Half-typed name"))
		await flush()

		// Simulate window-refocus refetch returning the ORIGINAL server content.
		await act(async () => {
			await queryClient.invalidateQueries({ queryKey: queryKeys.playbooks.file("demo", "playbook.json") })
		})
		await flush()

		expect(document.body.querySelector("input")!.value).toBe("Half-typed name")
	})

	it("shows an error state instead of spinning forever when playbook.json fails to load", async () => {
		playbooks.getFile.mockRejectedValue(new Error("nope"))
		await render(<FolderMetaForm playbookId="demo" disabled={false} onDirtyChange={vi.fn()} onNotice={vi.fn()} />)
		expect(document.body.textContent).toContain("Could not load playbook.json")
		expect(document.body.textContent).not.toContain("Loading metadata")
	})
})
