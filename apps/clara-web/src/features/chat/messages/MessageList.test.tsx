// @vitest-environment jsdom
import { textContent, type LocalChatMessage } from "@clara/shared"
import { act, useState } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageList, type MessageListProps } from "./MessageList"

function listProps(messages: LocalChatMessage[]): MessageListProps {
	return {
		messages,
		reactions: {},
		isRunning: false,
		isLoading: false,
		streamError: "",
		queuedSteerKeys: new Set(),
		queuedSteerIds: new Set(),
		editingIndex: null,
		editContent: "",
		viewportRef: null,
		onEditContentChange: vi.fn(),
		onStartEdit: vi.fn(),
		onSaveEdit: vi.fn(),
		onRevert: vi.fn(),
		onCancelEdit: vi.fn(),
		onReact: vi.fn(),
	}
}

function history(count: number): LocalChatMessage[] {
	return Array.from({ length: count }, (_, index) => ({
		id: index + 1,
		role: index % 2 ? "assistant" : "user",
		content: textContent(`Message ${index + 1}.`),
	}))
}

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

	it("mounts the latest ten and reveals earlier messages ten at a time without changing history", async () => {
		const messages = history(25)
		view = await renderUi(<MessageList {...listProps(messages)} />)
		const rows = () => [...view!.container.querySelectorAll(".chat-message")]
		const loadMore = () =>
			[...view!.container.querySelectorAll<HTMLButtonElement>("button")].find(
				(button) => button.textContent?.trim() === "Load more",
			)
		expect(rows()).toHaveLength(10)
		expect(rows()[0].textContent).toContain("Message 16.")
		expect(view.container.textContent).not.toContain("Message 1.")
		act(() => loadMore()!.click())
		expect(rows()).toHaveLength(20)
		expect(rows()[0].textContent).toContain("Message 6.")
		act(() => loadMore()!.click())
		expect(rows()).toHaveLength(25)
		expect(rows()[0].textContent).toContain("Message 1.")
		expect(loadMore()).toBeUndefined()
		expect(messages).toEqual(history(25))
	})

	it("keeps edit and reaction targets tied to the original transcript after windowing", async () => {
		const props = listProps(history(25))
		view = await renderUi(<MessageList {...props} />)
		act(() => {
			view!.container.querySelector<HTMLButtonElement>('[aria-label="Edit response and thinking"]')!.click()
			view!.container.querySelector<HTMLButtonElement>('[aria-label="heart"]')!.click()
		})
		expect(props.onStartEdit).toHaveBeenLastCalledWith(15)
		expect(props.onReact).toHaveBeenLastCalledWith(16, "heart")
		act(() =>
			[...view!.container.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent?.trim() === "Load more")!
				.click(),
		)
		act(() => view!.container.querySelector<HTMLButtonElement>('[aria-label="Edit and resend"]')!.click())
		expect(props.onStartEdit).toHaveBeenLastCalledWith(6)
	})

	it("rolls the ten-message window forward while a new response streams", async () => {
		const props = listProps(history(10))
		function StreamingHistory() {
			const [messages, setMessages] = useState(props.messages)
			return (
				<>
					<button
						onClick={() =>
							setMessages([...props.messages, { id: 11, role: "assistant", content: textContent("") }])
						}
					>
						Start reply
					</button>
					<button
						onClick={() =>
							setMessages([
								...props.messages,
								{ id: 11, role: "assistant", content: textContent("Streaming reply") },
							])
						}
					>
						Stream text
					</button>
					<MessageList {...props} messages={messages} activeAssistantId={11} isRunning />
				</>
			)
		}
		view = await renderUi(<StreamingHistory />)
		act(() => view!.container.querySelectorAll<HTMLButtonElement>("button")[0].click())
		expect(view.container.querySelectorAll(".chat-message")).toHaveLength(10)
		expect(view.container.textContent).not.toContain("Message 1.")
		expect(view.container.textContent).toContain("Message 2.")
		act(() => view!.container.querySelectorAll<HTMLButtonElement>("button")[1].click())
		expect(view.container.querySelectorAll(".chat-message")).toHaveLength(10)
		expect(view.container.textContent).toContain("Streaming reply")
	})

	it("counts displayed messages, including empty streaming and sending rows, rather than hidden empty rows", async () => {
		const props = listProps([
			...history(9),
			{ id: 10, role: "assistant", content: textContent("") },
			{ id: 11, role: "assistant", content: textContent("") },
			{ role: "user", clientKey: "sending", content: textContent("") },
		])
		view = await renderUi(<MessageList {...props} activeAssistantId={11} sendingKeys={new Set(["sending"])} />)
		expect(view.container.querySelectorAll(".chat-message")).toHaveLength(10)
		expect(view.container.textContent).not.toContain("Message 1.")
		expect(view.container.textContent).toContain("Message 2.")
		expect(view.container.textContent).toContain("sending")
		expect(view.container.textContent).not.toContain("(empty)")
	})
})
