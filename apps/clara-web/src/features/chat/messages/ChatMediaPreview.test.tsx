// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageImages } from "./MessageImages"
import { chatMediaId } from "./ChatMediaPreview"

const mocks = vi.hoisted(() => ({ details: vi.fn() }))
vi.mock("@/client", () => ({
	clara: { assets: { url: (id: string) => `/api/assets/${id}` }, media: { details: mocks.details } },
}))
let view: RenderResult | undefined
beforeEach(() => {
	mocks.details.mockReset()
	mocks.details.mockResolvedValue({
		id: "photo",
		filename: "Latest name.png",
		mimeType: "image/png",
		sizeBytes: 1024,
		url: "/api/assets/photo",
		description: "A garden",
		people: ["Clara"],
		tags: ["watercolour"],
		requestedPrompt: "A quiet garden.",
		generationPrompt: "Identity. A quiet garden.",
	})
})
afterEach(() => {
	view?.unmount()
	view = undefined
})
async function mount(onClick = vi.fn()) {
	view = await renderUi(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			<div onClick={onClick}>
				<MessageImages
					images={[{ type: "image", assetId: "photo", filename: "old.png", mimeType: "image/png" }]}
				/>
			</div>
		</QueryClientProvider>,
	)
	return onClick
}
async function open() {
	await act(async () => {
		view!.container.querySelector<HTMLButtonElement>(".chat-media-preview")!.click()
		await new Promise((resolve) => setTimeout(resolve, 20))
	})
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 20))
	})
}
it("loads current metadata only on click, exposes the library actions and prompts, and isolates modal clicks from message selection", async () => {
	const onClick = await mount()
	expect(mocks.details).not.toHaveBeenCalled()
	expect(view!.container.querySelector("a")).toBeNull()
	await open()
	const modal = document.querySelector('[role="dialog"]')!
	expect(modal.textContent).toContain("Latest name.png")
	expect(modal.textContent).toContain("A garden")
	expect(modal.textContent).toContain("Clara")
	expect(modal.textContent).toContain("watercolour")
	expect(modal.textContent).toContain("A quiet garden.")
	expect(modal.textContent).toContain("Edit details")
	expect(modal.textContent).toContain("Delete")
	expect(modal.querySelector("a")?.getAttribute("href")).toBe("/api/assets/photo?download=1")
	onClick.mockClear()
	act(() => modal.querySelector<HTMLImageElement>("img")!.click())
	expect(onClick).not.toHaveBeenCalled()
})
it("preserves read-only actions for shared media", async () => {
	mocks.details.mockResolvedValue({
		id: "photo",
		filename: "shared.png",
		mimeType: "image/png",
		sizeBytes: 4,
		url: "/api/assets/photo",
		readOnly: true,
		origin: "clara-subconscious",
	})
	await mount()
	await open()
	const modal = document.querySelector('[role="dialog"]')!
	expect(modal.textContent).toContain("Clara · subconscious")
	expect(modal.textContent).not.toContain("Edit details")
	expect(modal.textContent).not.toContain("Delete")
})
it("keeps unavailable media in a closable error dialog", async () => {
	mocks.details.mockRejectedValue(new Error("Media unavailable"))
	await mount()
	await open()
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Media unavailable")
	expect(document.querySelector('[aria-label="Close preview"]')).not.toBeNull()
})
it("only resolves owned, same-origin media routes", () => {
	expect(chatMediaId("/api/assets/photo?download=1")).toBe("photo")
	expect(chatMediaId("/api/media/shared%3Aphoto")).toBe("shared:photo")
	expect(chatMediaId("https://example.com/api/assets/photo")).toBeNull()
	expect(chatMediaId("/api/assets/invalid%Q0")).toBeNull()
	expect(chatMediaId("/other/photo")).toBeNull()
})
