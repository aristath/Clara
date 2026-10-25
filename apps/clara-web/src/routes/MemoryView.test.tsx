// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { MemoryRecord } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { MemoryView } from "./MemoryView"

vi.mock("../components/CodeEditor", () => ({
	CodeEditor: ({
		value,
		onChange,
		ariaLabel,
	}: {
		value: string
		onChange: (text: string) => void
		ariaLabel: string
	}) => <textarea aria-label={ariaLabel} value={value} onChange={(event) => onChange(event.currentTarget.value)} />,
}))
let view: RenderResult | undefined
let client: QueryClient | undefined
afterEach(() => {
	view?.unmount()
	client?.clear()
	vi.restoreAllMocks()
})
const memory: MemoryRecord = {
	id: "history",
	hash: "opened-version",
	title: "Meeting Daphne",
	content: "Aristeidis met Daphne in 2008.",
	metadata: { memory_type: "user-history", event_time: { date: "2008" } },
	taxonomies: {
		memory_type: [{ type: "text", text: "user-history" }],
		event_time: [{ type: "time", time: { date: "2008" } }],
	},
	originalAccounts: [{ text: "I met her in 2008." }],
	sources: [{ session_id: "conversation", message_id: 17, part: 0, recorded_at: "2026-01-01T00:00:00Z" }],
}
async function setup(record: MemoryRecord = memory, openEditor = true) {
	vi.spyOn(clara.memory, "stats").mockResolvedValue({ totalMemories: 1, recentMemories: 0, source: "markdown" })
	vi.spyOn(clara.memory, "list").mockResolvedValue({ items: [record], total: 1, source: "markdown" })
	vi.spyOn(clara.memory, "get").mockResolvedValue(record)
	client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<MemoryView />
		</QueryClientProvider>,
	)
	await settle()
	if (openEditor) {
		act(() => view!.container.querySelector<HTMLButtonElement>(".memory-row-button")!.click())
		await settle()
	}
	return { container: document.body }
}
async function settle() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10))
	})
}
function edit(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const prototype =
		element instanceof HTMLTextAreaElement
			? window.HTMLTextAreaElement.prototype
			: window.HTMLInputElement.prototype
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!
	act(() => {
		setter.call(element, value)
		element.dispatchEvent(new Event("input", { bubbles: true }))
	})
}
function labelled(container: HTMLElement, text: string) {
	const label = [...container.querySelectorAll("label")].find((item) => item.textContent === text)!
	return document.getElementById(label.htmlFor) as HTMLInputElement | HTMLTextAreaElement
}
it("shows editable categories and original accounts, and opens the referenced chat message", async () => {
	const source = vi.spyOn(clara.sessions, "messages").mockResolvedValue([
		{
			id: 17,
			role: "user",
			content: { version: 1, parts: [{ type: "text", text: "The original source message from chat." }] },
			created_at: 1,
		} as never,
	])
	const { container } = await setup()
	expect(container.textContent).toContain("user-history")
	act(() =>
		[...container.querySelectorAll("button")]
			.find((b) => b.textContent === "Original accounts and sources")!
			.click(),
	)
	await settle()
	expect(container.textContent).toContain("I met her in 2008.")
	const link = [...container.querySelectorAll("button")].find((item) =>
		item.textContent?.includes("View user message #17"),
	)!
	act(() => link.click())
	await settle()
	expect(source).toHaveBeenCalledWith("conversation")
	await vi.waitFor(async () => {
		await settle()
		expect(document.body.textContent).toContain("The original source message from chat.")
	})
})
it("saves a corrected standalone memory while retaining its editable category and native date metadata", async () => {
	const update = vi
		.spyOn(clara.memory, "update")
		.mockResolvedValue({ ...memory, content: "Aristeidis met Daphne in 2009." })
	const { container } = await setup()
	edit(labelled(container, "Memory"), "Aristeidis met Daphne in 2009.")
	act(() => [...container.querySelectorAll("button")].find((item) => item.textContent === "Save")!.click())
	await settle()
	expect(update).toHaveBeenCalledWith(
		"history",
		expect.objectContaining({
			expectedHash: "opened-version",
			title: "Meeting Daphne",
			content: "Aristeidis met Daphne in 2009.",
			metadata: { memory_type: "user-history", event_time: { date: "2008" } },
		}),
	)
	expect(update.mock.calls[0][1]).not.toHaveProperty("originalAccount")
})
it("creates an unlabelled memory with optional original testimony through the same form", async () => {
	const create = vi.spyOn(clara.memory, "create").mockResolvedValue({ id: "new" })
	const { container } = await setup(memory, false)
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "New memory")!.click())
	await settle()
	const createPanel = container.querySelector<HTMLElement>(".memory-editor")!
	act(() =>
		[...createPanel.querySelectorAll("button")]
			.find((b) => b.textContent === "Original accounts and sources")!
			.click(),
	)
	await settle()
	edit(labelled(createPanel, "Memory"), "A self-contained personal account.")
	edit(labelled(createPanel, "Original account (optional)"), "My exact original words.")
	act(() => [...createPanel.querySelectorAll("button")].find((item) => item.textContent === "Save")!.click())
	await settle()
	expect(create).toHaveBeenCalledWith({
		content: "A self-contained personal account.",
		tags: [],
		metadata: {},
		originalAccount: "My exact original words.",
	})
})

it("retains the draft and original write version after a conflict until the user loads the latest memory", async () => {
	const failure = Object.assign(new Error("This memory changed elsewhere."), { status: 409 })
	const update = vi.spyOn(clara.memory, "update").mockRejectedValue(failure)
	const { container } = await setup()
	const latest = { ...memory, hash: "latest-version", content: "Clara's newer correction." }
	vi.mocked(clara.memory.get).mockResolvedValue(latest)
	edit(labelled(container, "Memory"), "My unsaved correction.")
	act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click())
	await vi.waitFor(async () => {
		await settle()
		expect(container.textContent).toContain("Your draft is kept")
	})
	const draft = labelled(container, "Memory")
	expect(draft.value).toBe("My unsaved correction.")
	expect(update.mock.calls[0][1]).toMatchObject({ expectedHash: "opened-version", content: "My unsaved correction." })
	expect(update).toHaveBeenCalledTimes(1)
	act(() =>
		[...container.querySelectorAll("button")]
			.find((button) => button.textContent === "Replace draft with latest")!
			.click(),
	)
	expect(draft.value).toBe("Clara's newer correction.")
	update.mockResolvedValue({ ...latest, hash: "saved-version", content: "A reviewed correction." })
	edit(draft, "A reviewed correction.")
	act(() => [...container.querySelectorAll("button")].find((button) => button.textContent === "Save")!.click())
	await settle()
	expect(update.mock.calls[1][1]).toMatchObject({ expectedHash: "latest-version", content: "A reviewed correction." })
})

it("uses the body as a preview and edits a title-free memory without inventing a title", async () => {
	const record = { ...memory, title: undefined }
	const update = vi
		.spyOn(clara.memory, "update")
		.mockResolvedValue({ ...record, content: "Aristeidis met Daphne in 2009." })
	const { container } = await setup(record)
	expect(container.querySelector(".memory-row-button")?.textContent).toContain(record.content)
	expect((labelled(container, "Title (optional)") as HTMLInputElement).value).toBe("")
	edit(labelled(container, "Memory"), "Aristeidis met Daphne in 2009.")
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	expect(update).toHaveBeenCalledWith(
		record.id,
		expect.objectContaining({ title: "", content: "Aristeidis met Daphne in 2009." }),
	)
})

it("keeps the browser compact until a memory is opened, and has no navigation controls on a new draft", async () => {
	const { container } = await setup(memory, false)
	expect(container.querySelector('[role="dialog"]')).toBeNull()
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "New memory")!.click())
	await settle()
	expect(container.querySelector('[aria-label="Next memory"]')).toBeNull()
	const draft = labelled(container, "Memory")
	edit(draft, "An unsaved thought.")
	act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close memory editor"]')!.click())
	await settle()
	expect(container.textContent).toContain("Discard changes?")
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "Keep editing")!.click())
	await settle()
	expect(draft.value).toBe("An unsaved thought.")
})

it("opens a recall match outside the current list and refreshes the trial after saving", async () => {
	const preview = vi.spyOn(clara.memory, "preview").mockResolvedValue({
		text: "My message",
		role: "user",
		status: "ready",
		enabled: true,
		limit: 3,
		minScore: 0.5,
		timeoutMs: 1800,
		elapsedMs: 50,
		candidates: [{ id: "outside-page", content: "Another complete memory", score: 0.9, reason: "included" }],
	})
	const update = vi
		.spyOn(clara.memory, "update")
		.mockResolvedValue({ ...memory, id: "outside-page", content: "Edited from a recall result." })
	const { container } = await setup(memory, false)
	act(() => {
		;[...container.querySelectorAll('[role="tab"]')]
			.find((b) => b.textContent?.includes("Test recall"))!
			.dispatchEvent(new MouseEvent("click", { bubbles: true }))
	})
	await settle()
	edit(labelled(container, "Message to test"), "My message")
	act(() =>
		[...container.querySelectorAll("button")]
			.find((b) => b.type === "submit" && b.textContent?.includes("Test recall"))!
			.click(),
	)
	await settle()
	vi.mocked(clara.memory.get).mockResolvedValue({ ...memory, id: "outside-page" })
	act(() => container.querySelector<HTMLButtonElement>(".memory-recall-result")!.click())
	await settle()
	expect(clara.memory.get).toHaveBeenLastCalledWith("outside-page")
	edit(labelled(container, "Memory"), "Edited from a recall result.")
	act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "Save")!.click())
	await settle()
	expect(update).toHaveBeenCalledWith(
		"outside-page",
		expect.objectContaining({ content: "Edited from a recall result." }),
	)
	expect(preview).toHaveBeenCalledTimes(2)
	expect(labelled(container, "Message to test").value).toBe("My message")
})
