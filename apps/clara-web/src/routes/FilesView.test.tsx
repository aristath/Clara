// @vitest-environment jsdom
import type { WorkspaceFileEntry, WorkspaceFileList } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "../test/render"
import { FilesView } from "./FilesView"

const { list, read } = vi.hoisted(() => ({ list: vi.fn(), read: vi.fn() }))
vi.mock("../client", () => ({
	clara: { files: { list, read, rawUrl: (path: string) => `/api/files/raw?path=${path}` } },
}))
vi.mock("../components/CodeEditor", () => ({ CodeEditor: () => null }))

function entry(
	name: string,
	sizeBytes: number | null,
	updatedAt: string | null,
	type: "file" | "dir" = "file",
): WorkspaceFileEntry {
	return { name, path: name, type, sizeBytes, updatedAt, extension: "", textLike: false, image: false }
}
const entries = [
	entry("z-folder", null, "2024-01-01T00:00:00Z", "dir"),
	entry("small.txt", 128, "2026-01-01T00:00:00Z"),
	entry("unknown.dat", null, null),
	entry("a-folder", null, "2026-01-01T00:00:00Z", "dir"),
	entry("large.bin", 4096, "2024-01-01T00:00:00Z"),
	entry("empty.txt", 0, "2025-01-01T00:00:00Z"),
]
let view: RenderResult
let client: QueryClient
beforeEach(() => {
	list.mockImplementation((path: string) =>
		Promise.resolve({ path, parentPath: path ? "" : null, entries } satisfies WorkspaceFileList),
	)
	read.mockResolvedValue(null)
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
})
afterEach(() => {
	view?.unmount()
	client.clear()
	vi.clearAllMocks()
})
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20))
	})
}
async function mount() {
	view = await renderUi(
		<QueryClientProvider client={client}>
			<FilesView />
		</QueryClientProvider>,
	)
	await flush()
}
function click(node: Element) {
	act(() => {
		node.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
}
function header(label: string) {
	return [...view.container.querySelectorAll("th")].find((node) => node.textContent === label)!
}
function sort(label: string) {
	click(header(label).querySelector("button")!)
}
function names() {
	return [...view.container.querySelectorAll("tbody tr")].map((row) => row.querySelector("td p")?.textContent)
}

it("toggles numeric size ordering, keeps folders first, and puts unknown sizes last", async () => {
	await mount()
	expect(names()).toEqual(["a-folder", "z-folder", "empty.txt", "large.bin", "small.txt", "unknown.dat"])
	expect(header("Name").getAttribute("aria-sort")).toBe("ascending")
	sort("Size")
	expect(names()).toEqual(["a-folder", "z-folder", "large.bin", "small.txt", "empty.txt", "unknown.dat"])
	expect(header("Size").getAttribute("aria-sort")).toBe("descending")
	expect(header("Name").getAttribute("aria-sort")).toBe("none")
	sort("Size")
	expect(names()).toEqual(["a-folder", "z-folder", "empty.txt", "small.txt", "large.bin", "unknown.dat"])
	expect(header("Size").getAttribute("aria-sort")).toBe("ascending")
	expect(entries.map((item) => item.name)).toEqual([
		"z-folder",
		"small.txt",
		"unknown.dat",
		"a-folder",
		"large.bin",
		"empty.txt",
	])
})

it("toggles modification-date ordering for files and folders, then restores name ordering", async () => {
	await mount()
	sort("Updated")
	expect(names()).toEqual(["a-folder", "z-folder", "small.txt", "empty.txt", "large.bin", "unknown.dat"])
	sort("Updated")
	expect(names()).toEqual(["z-folder", "a-folder", "large.bin", "empty.txt", "small.txt", "unknown.dat"])
	sort("Name")
	expect(names()).toEqual(["a-folder", "z-folder", "empty.txt", "large.bin", "small.txt", "unknown.dat"])
	sort("Name")
	expect(names()).toEqual(["z-folder", "a-folder", "unknown.dat", "small.txt", "large.bin", "empty.txt"])
})

it("keeps selection and sort order when refreshing or navigating into a folder", async () => {
	await mount()
	const row = [...view.container.querySelectorAll("tbody tr")].find((node) =>
		node.textContent?.includes("small.txt"),
	)!
	click(row)
	await flush()
	sort("Size")
	expect(view.container.querySelector(".selected-row")?.textContent).toContain("small.txt")
	click(view.container.querySelector('[aria-label="Refresh files"]')!)
	await flush()
	expect(header("Size").getAttribute("aria-sort")).toBe("descending")
	const folder = [...view.container.querySelectorAll("tbody tr")].find((node) =>
		node.textContent?.includes("a-folder"),
	)!
	act(() => {
		folder.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }))
	})
	await flush()
	expect(list).toHaveBeenCalledWith("a-folder")
	expect(header("Size").getAttribute("aria-sort")).toBe("descending")
	expect(names()).toEqual(["a-folder", "z-folder", "large.bin", "small.txt", "empty.txt", "unknown.dat"])
})

it("compares timestamps across timezone offsets and breaks ties by name", async () => {
	list.mockResolvedValue({
		path: "",
		parentPath: null,
		entries: [
			entry("z.txt", 10, "2026-01-01T00:00:00Z"),
			entry("a.txt", 10, "2026-01-01T00:00:00Z"),
			entry("east.txt", 10, "2026-01-01T01:00:00+02:00"),
			entry("invalid.txt", 10, "invalid"),
		],
	})
	await mount()
	sort("Updated")
	expect(names()).toEqual(["a.txt", "z.txt", "east.txt", "invalid.txt"])
	sort("Updated")
	expect(names()).toEqual(["east.txt", "a.txt", "z.txt", "invalid.txt"])
})
