// @vitest-environment jsdom
import { textContent, type ActiveContextSummary, type LocalChatMessage } from "@clara/shared"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageList } from "./MessageList"

describe("chat/MessageList context summary", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("renders the active summary as a collapsed divider at its raw-history boundary", async () => {
		const onStartEdit = vi.fn()
		const onReact = vi.fn()
		const messages: LocalChatMessage[] = [
			{ id: 10, role: "user", content: textContent("first") },
			{ id: 12, role: "assistant", content: textContent("second") },
			{ id: 18, role: "user", content: textContent("current") },
		]
		const summary: ActiveContextSummary = {
			snapshotId: 3,
			summaryMessageId: 15,
			content: textContent("The earlier discussion established the exact decision."),
			coveredThroughMessageId: 12,
			sourceMessageCount: 2,
			hierarchyLevel: 0,
			createdAt: 20,
		}

		view = await renderUi(
			<MessageList
				messages={messages}
				contextSummaries={[summary]}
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
		const divider = stack?.querySelector("details.context-summary-divider")
		expect(divider?.hasAttribute("open")).toBe(false)
		expect(divider?.querySelector("summary")?.textContent).toContain("2 earlier messages compacted")
		expect(divider?.textContent).toContain("The earlier discussion established the exact decision.")
		expect([...stack!.children].indexOf(divider!)).toBe(2)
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
				contextSummaries={[]}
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
