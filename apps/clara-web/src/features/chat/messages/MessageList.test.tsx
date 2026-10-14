// @vitest-environment jsdom
import { textContent, type LocalChatMessage } from "@clara/shared"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageList } from "./MessageList"

describe("chat/MessageList", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("preserves original message order and edit and reaction targets", async () => {
		const onStartEdit = vi.fn()
		const onReact = vi.fn()
		const messages: LocalChatMessage[] = [
			{ id: 10, role: "user", content: textContent("first") },
			{ id: 12, role: "assistant", content: textContent("second") },
			{ id: 18, role: "user", content: textContent("current") },
		]

		view = await renderUi(
			<MessageList
				messages={messages}
				reactions={{}}
				isRunning={false}
				isLoading={false}
				streamError=""
				queuedSteerKeys={new Set()}
				queuedSteerIds={new Set()}
				editingIndex={null}
				editContent=""
				viewportRef={() => undefined}
				onEditContentChange={() => undefined}
				onStartEdit={onStartEdit}
				onSaveEdit={() => undefined}
				onRevert={() => undefined}
				onCancelEdit={() => undefined}
				onReact={onReact}
			/>,
		)

		const stack = view.container.querySelector(".chat-message-stack")
		expect(stack?.children).toHaveLength(3)
		expect([...stack!.children].map((row) => row.textContent)).toEqual([
			expect.stringContaining("first"),
			expect.stringContaining("second"),
			expect.stringContaining("current"),
		])
		view.container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend"]')?.click()
		view.container.querySelector<HTMLButtonElement>('button[aria-label="heart"]')?.click()
		expect(onStartEdit).toHaveBeenCalledWith(0)
		expect(onReact).toHaveBeenCalledWith(12, "heart")
	})

	it("passes the exact transcript index to revert", async () => {
		const onRevert = vi.fn()
		view = await renderUi(
			<MessageList
				messages={[{ id: 10, role: "user", content: textContent("first") }]}
				reactions={{}}
				isRunning={false}
				isLoading={false}
				streamError=""
				queuedSteerKeys={new Set()}
				queuedSteerIds={new Set()}
				editingIndex={0}
				editContent="first"
				viewportRef={() => undefined}
				onEditContentChange={() => undefined}
				onStartEdit={() => undefined}
				onSaveEdit={() => undefined}
				onRevert={onRevert}
				onCancelEdit={() => undefined}
				onReact={() => undefined}
			/>,
		)

		const revert = [...view.container.querySelectorAll<HTMLButtonElement>("button")].find(
			(button) => button.textContent?.trim() === "Revert",
		)
		revert?.click()
		expect(onRevert).toHaveBeenCalledWith(0)
	})
})
