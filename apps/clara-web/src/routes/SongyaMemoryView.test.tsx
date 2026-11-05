// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import type { SongyaRecord } from "@clara/shared"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "../client"
import { MemoryView } from "./MemoryView"

let view: RenderResult | undefined, client: QueryClient | undefined
afterEach(() => {
	view?.unmount()
	client?.clear()
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})
const memory: SongyaRecord = {
	id: "m_123456789abc",
	kind: "memories",
	title: "A cello rehearsal",
	user: "user-1",
	body: "I felt nervous.",
	time: { description: "Around college" },
	relations: [{ type: "about", target: "e_123456789abc" }],
}
async function setup() {
	vi.spyOn(clara.memory, "configuration").mockResolvedValue({
		engine: "songya",
		store: "/tmp/memory",
		config: "/tmp/memory/config.json",
		model: "fixture",
		base_url: "http://unused",
		incomplete: false,
		owners: ["user-1", "clara"],
	})
	vi.spyOn(clara.memory, "songyaList").mockResolvedValue({
		items: [{ id: memory.id, kind: memory.kind, user: memory.user, title: memory.title, preview: memory.body }],
		total: 1,
	})
	vi.spyOn(clara.memory, "songyaGet").mockResolvedValue(memory)
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<MemoryView />
		</QueryClientProvider>,
	)
	await vi.waitFor(() => expect(document.body.textContent).toContain("A cello rehearsal"))
}
function click(text: string) {
	const button = [...document.body.querySelectorAll("button")].find(
		(b) => b.textContent === text || b.getAttribute("aria-label") === text,
	)!
	act(() => button.click())
}
async function field(label: string, text: string) {
	await vi.waitFor(() =>
		expect([...document.body.querySelectorAll("label")].some((l) => l.textContent === label)).toBe(true),
	)
	const node = [...document.body.querySelectorAll("label")].find((l) => l.textContent === label)!
	const input = document.getElementById(node.htmlFor) as HTMLInputElement | HTMLTextAreaElement
	const prototype =
		input instanceof HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native setter drives React input events.
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")!.set!
	act(() => {
		setter.call(input, text)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}
it("browses Songya and enriches a memory without touching legacy APIs or replacing its connections", async () => {
	const old = vi.spyOn(clara.memory, "list")
	const save = vi.spyOn(clara.memory, "songyaSave").mockResolvedValue({ status: "ok", data: { status: "committed" } })
	await setup()
	expect(document.body.textContent).toContain(memory.body)
	click("Read A cello rehearsal")
	await vi.waitFor(() => expect(document.body.textContent).toContain("Around college"))
	click("Enrich memory")
	await field("Add to this memory", "I felt joyful afterwards.")
	click("Save")
	await vi.waitFor(() => expect(save).toHaveBeenCalledOnce())
	expect(save.mock.calls[0][0]).toEqual({ id: memory.id, user: "user-1", append: "I felt joyful afterwards." })
	expect(old).not.toHaveBeenCalled()
	expect(document.body.textContent).not.toContain("Delete memory")
})
it("creates on HTTP origins and keeps the draft and receipt stable after a failed acknowledgement", async () => {
	const cryptoLike = globalThis.crypto
	vi.stubGlobal("crypto", { getRandomValues: cryptoLike.getRandomValues.bind(cryptoLike) })
	const save = vi
		.spyOn(clara.memory, "songyaSave")
		.mockRejectedValueOnce(new Error("Reply lost; inspect or retry this request"))
		.mockResolvedValue({ status: "ok", data: { status: "committed" } })
	await setup()
	click("New memory")
	await field("Memory", "A nervous cello rehearsal.")
	await field("Connected entities, one name per line", "Alex\nMusic school")
	await field("When it happened", "Around college")
	click("Save")
	await vi.waitFor(() => expect(document.body.textContent).toContain("Reply lost"))
	const text = document.body.querySelector("textarea")!
	expect(text.value).toBe("A nervous cello rehearsal.")
	click("Save")
	await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(2))
	expect(save.mock.calls[1]).toEqual(save.mock.calls[0])
	expect(save.mock.calls[0][0]).toEqual({
		text: "A nervous cello rehearsal.",
		entities: [{ name: "Alex" }, { name: "Music school" }],
		time: "Around college",
		user: "user-1",
	})
})
