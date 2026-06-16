// @vitest-environment jsdom
import { MessageSquareText } from "lucide-react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { NavRow } from "./NavRow"

describe("shell/NavRow", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders its label", async () => {
		view = await renderUi(<NavRow icon={MessageSquareText} label="Chat" onClick={() => undefined} />)
		expect(view.container.textContent).toContain("Chat")
	})

	it("fires onClick when tapped", async () => {
		const onClick = vi.fn()
		view = await renderUi(<NavRow icon={MessageSquareText} label="Chat" onClick={onClick} />)
		view.container.querySelector("button")?.click()
		expect(onClick).toHaveBeenCalledOnce()
	})

	it("marks the active row with aria-current", async () => {
		view = await renderUi(<NavRow icon={MessageSquareText} label="Chat" active onClick={() => undefined} />)
		expect(view.container.querySelector('button[aria-current="true"]')).toBeTruthy()
	})
})
