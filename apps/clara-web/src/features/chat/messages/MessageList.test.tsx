// @vitest-environment jsdom
import { normalizeContent, textContent, type LocalChatMessage, type MessagePart } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, useState, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi as renderBase, type RenderResult } from "@/test/render"
import { MessageList, type MessageListProps } from "./MessageList"

function renderUi(ui: ReactNode) {
	return renderBase(
		<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
			{ui}
		</QueryClientProvider>,
	)
}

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

const thought = (value: string): MessagePart => ({ type: "text", text: `<think>${value}</think>` })
function action(id: string, name: string): MessagePart[] {
	return [
		{ type: "tool_call", id, name, args: {} },
		{ type: "tool_result", id, name, result: "Done" },
	]
}

describe("chat/MessageList", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("reveals actions only for the selected message, supports keyboard selection, and cancels without editing", async () => {
		const props = { ...listProps(history(4)), onResend: vi.fn() }
		view = await renderUi(<MessageList {...props} />)
		const toolbar = () => view!.container.querySelector('[aria-label="Message actions"]')
		expect(toolbar()).toBeNull()
		expect(view.container.querySelector('[aria-label="Edit and resend"]')).toBeNull()
		const contents = view.container.querySelectorAll<HTMLElement>(".chat-message-content")
		act(() => contents[0].click())
		expect(toolbar()?.textContent).toBe("EditResendRevertCancel")
		expect(props.onStartEdit).not.toHaveBeenCalled()
		act(() => {
			contents[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
		})
		expect(view.container.querySelectorAll('[aria-label="Message actions"]')).toHaveLength(1)
		expect(toolbar()?.closest(".chat-message")?.classList.contains("assistant")).toBe(true)
		act(() =>
			[...toolbar()!.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Resend")!
				.click(),
		)
		expect(props.onResend).toHaveBeenCalledWith(1)
		act(() =>
			[...toolbar()!.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent === "Cancel")!
				.click(),
		)
		expect(toolbar()).toBeNull()
		expect(props.onRevert).not.toHaveBeenCalled()
	})

	it("leaves links, disclosures, and text selection alone", async () => {
		const props = listProps([
			{ id: 1, role: "assistant", content: textContent("[Link](#example)\n\n<think>Private step</think>") },
		])
		view = await renderUi(<MessageList {...props} />)
		act(() => view!.container.querySelector<HTMLAnchorElement>("a")!.click())
		act(() => view!.container.querySelector<HTMLElement>("summary")!.click())
		expect(view.container.querySelector('[aria-label="Message actions"]')).toBeNull()
		const selection = window.getSelection()!
		const range = document.createRange()
		range.selectNodeContents(view.container.querySelector("p")!)
		selection.addRange(range)
		act(() => view!.container.querySelector<HTMLElement>(".chat-message-content")!.click())
		expect(view.container.querySelector('[aria-label="Message actions"]')).toBeNull()
		selection.removeAllRanges()
		act(() => view!.container.querySelector<HTMLElement>(".chat-message-content")!.click())
		const resend = [
			...view.container.querySelectorAll<HTMLButtonElement>('[aria-label="Message actions"] button'),
		].find((button) => button.textContent === "Resend")!
		expect(resend.disabled).toBe(true)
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
		act(() => view!.container.querySelector<HTMLElement>(".chat-message.user .chat-message-content")!.click())
		view.container.querySelector<HTMLButtonElement>('button[aria-label="Edit and resend"]')?.click()
		view.container.querySelector<HTMLButtonElement>('button[aria-label="heart"]')?.click()
		expect(onStartEdit).toHaveBeenCalledWith(0)
		expect(onReact).toHaveBeenCalledWith(12, "heart")
	})

	it("groups consecutive thinking and actions across messages, retaining prose and original reaction targets", async () => {
		const messages: LocalChatMessage[] = [
			{ id: 1, role: "user", content: textContent("Correct the example") },
			{
				id: 2,
				role: "assistant",
				content: normalizeContent({
					parts: [
						thought("Check the correction"),
						{ type: "text", text: "Visible **correction**." },
						...action("first", "tools_list"),
					],
				}),
			},
			{
				id: 3,
				role: "assistant",
				content: normalizeContent({
					parts: [thought("Look up the record"), ...action("second", "memory_query")],
				}),
			},
			{
				id: 4,
				role: "assistant",
				content: normalizeContent({ parts: [thought("Save the record"), ...action("third", "memory_record")] }),
			},
			{ id: 5, role: "assistant", content: textContent("Correction saved.") },
		]
		const original = JSON.stringify(messages)
		const props = listProps(messages)
		view = await renderUi(<MessageList {...props} />)
		const groups = [...view.container.querySelectorAll<HTMLDetailsElement>(".activity-group")]
		expect(groups).toHaveLength(2)
		expect(groups.every((group) => !group.open)).toBe(true)
		expect(groups[0].querySelector("summary")?.textContent).toBe("Thinking")
		expect(groups[1].querySelector("summary")?.textContent).toBe(
			"tools_list • Thinking • memory_query • Thinking • memory_record",
		)
		expect(groups[0].textContent).toContain("Check the correction")
		expect(groups[1].querySelectorAll(".activity-steps > li")).toHaveLength(5)
		expect(groups[1].textContent).toMatch(/tools_list.*Look up.*memory_query.*Save the record.*memory_record/s)
		expect(view.container.querySelector(".markdown-content > p strong")?.textContent).toBe("correction")
		expect(view.container.textContent).toContain("Correction saved.")
		act(() => groups[1].querySelectorAll<HTMLElement>(".activity-steps > li")[1].click())
		expect(groups[1].querySelector('[aria-label="Message actions"]')?.textContent).not.toContain("Edit")
		act(() => groups[1].querySelector<HTMLButtonElement>('[aria-label="heart"]')!.click())
		expect(props.onStartEdit).not.toHaveBeenCalled()
		expect(props.onReact).toHaveBeenCalledWith(3, "heart")
		expect(JSON.stringify(messages)).toBe(original)
	})

	it("updates the closed summary for live work and preserves the user's expansion choice", async () => {
		const props = listProps([])
		function Live() {
			const [step, setStep] = useState(0)
			const parts: MessagePart[] =
				step === 0
					? [thought("Plan")]
					: [
							thought("Plan"),
							{ type: "tool_call", id: "query", name: "memory_query", args: {} },
							...(step >= 2
								? [{ type: "tool_result" as const, id: "query", name: "memory_query", result: "Done" }]
								: []),
							...(step >= 2 ? [thought("Consider the result")] : []),
						]
			return (
				<>
					<button onClick={() => setStep(step + 1)}>Advance step</button>
					<MessageList
						{...props}
						messages={[{ id: 8, role: "assistant", content: normalizeContent({ parts }) }]}
						activeAssistantId={step < 3 ? 8 : null}
						isRunning={step < 3}
					/>
				</>
			)
		}
		view = await renderUi(<Live />)
		const group = view.container.querySelector<HTMLDetailsElement>(".activity-group")!
		expect(group.open).toBe(false)
		expect(group.getAttribute("aria-busy")).toBe("true")
		expect(group.querySelector("summary")?.textContent).toBe("Thinking…")
		group.open = true
		act(() => view!.container.querySelector<HTMLButtonElement>("button")!.click())
		expect(view.container.querySelector(".activity-group")).toBe(group)
		expect(group.open).toBe(true)
		expect(group.querySelector("summary")?.textContent).toBe("Thinking • memory_query…")
		act(() => view!.container.querySelector<HTMLButtonElement>("button")!.click())
		expect(group.querySelector("summary")?.textContent).toBe("Thinking • memory_query • Thinking…")
		act(() => view!.container.querySelector<HTMLButtonElement>("button")!.click())
		expect(group.getAttribute("data-processing")).toBe("false")
		expect(group.querySelector("summary")?.textContent).toBe("Thinking • memory_query • Thinking")
		expect(group.open).toBe(true)
	})

	it("shows every repeated tool invocation in the closed summary", async () => {
		view = await renderUi(
			<MessageList
				{...listProps([
					{
						id: 9,
						role: "assistant",
						content: normalizeContent({
							parts: [
								thought("Start checking"),
								...Array.from({ length: 10 }, (_, index) =>
									action(`query-${index}`, "memory_query"),
								).flat(),
								thought("Consider what I found"),
							],
						}),
					},
				])}
			/>,
		)
		const group = view.container.querySelector<HTMLDetailsElement>(".activity-group")!
		expect(group.open).toBe(false)
		expect(group.querySelector("summary")?.textContent).toBe(
			["Thinking", ...Array<string>(10).fill("memory_query"), "Thinking"].join(" • "),
		)
	})

	it("preserves inline sound controls and treats quoted thinking tags as ordinary code", async () => {
		const sound: MessagePart = {
			type: "tool_call",
			id: "sound",
			name: "play_sfx",
			args: { sequence: "laugh" },
		}
		view = await renderUi(
			<MessageList
				{...listProps([
					{
						id: 7,
						role: "assistant",
						content: normalizeContent({
							parts: [
								{ type: "text", text: "Before **" },
								sound,
								{ type: "text", text: " after**.\n\n```xml\n<think>example</think>\n```" },
							],
						}),
					},
				])}
			/>,
		)
		expect(view.container.querySelector(".activity-group")).toBeNull()
		expect(view.container.querySelector("p strong .sfx-play-button")).toBeTruthy()
		expect(view.container.querySelector("pre code")?.textContent).toBe("<think>example</think>\n")
	})

	it("keeps native sound replay beside one-sided prose without shortcode metadata", async () => {
		view = await renderUi(
			<MessageList
				{...listProps([
					{
						id: 8,
						role: "assistant",
						content: normalizeContent({
							parts: [
								{ type: "text", text: "A little laugh: " },
								{
									type: "tool_call",
									id: "native-sound",
									name: "play_sfx",
									args: { sequence: "laugh" },
								},
								{
									type: "tool_result",
									id: "native-sound",
									name: "play_sfx",
									result: "Sound performance finished.",
								},
							],
						}),
					},
				])}
			/>,
		)
		const control = view.container.querySelector(".sfx-play-button")
		expect(control).toBeTruthy()
		expect(control?.closest(".activity-group")).toBeNull()
		expect(control?.parentElement?.textContent).toContain("A little laugh:")
	})

	it("keeps background actions processing until their terminal outcome arrives", async () => {
		function Background() {
			const [done, setDone] = useState(false)
			const parts: MessagePart[] = [
				{ type: "tool_call", id: "video", name: "generate_video", args: {} },
				{
					type: "tool_result",
					id: "video",
					name: "generate_video",
					result: 'Tool job accepted.\n{"job_id":"job"}',
				},
				...(done
					? [
							{
								type: "tool_result" as const,
								id: "job-result:job",
								name: "generate_video",
								result: "Background job job cancelled.",
							},
						]
					: []),
			]
			return (
				<>
					<button onClick={() => setDone(true)}>Finish background work</button>
					<MessageList {...listProps([{ id: 5, role: "assistant", content: normalizeContent({ parts }) }])} />
				</>
			)
		}
		view = await renderUi(<Background />)
		const group = view.container.querySelector<HTMLDetailsElement>(".activity-group")!
		expect(group.getAttribute("aria-busy")).toBe("true")
		expect(group.querySelector("summary")?.textContent).toBe("generate_video…")
		act(() => view!.container.querySelector<HTMLButtonElement>("button")!.click())
		expect(group.getAttribute("aria-busy")).toBe("false")
		expect(group.querySelector("summary")?.textContent).toBe("generate_video")
		expect(group.textContent).toContain("cancelled")
	})

	it("marks the actual active message rather than an unrelated trailing activity", async () => {
		const props = listProps([
			{ id: 2, role: "assistant", content: textContent("<think>Current work</think>") },
			{ id: 3, role: "assistant", content: textContent("An independently delivered update.") },
			{ id: 4, role: "assistant", content: textContent("<think>Archived work</think>") },
		])
		view = await renderUi(<MessageList {...props} activeAssistantId={2} isRunning />)
		const groups = view.container.querySelectorAll(".activity-group")
		expect(groups[0].getAttribute("aria-busy")).toBe("true")
		expect(groups[1].getAttribute("aria-busy")).toBe("false")
	})

	it("keeps disclosures separate across user messages", async () => {
		const props = listProps([
			{ id: 1, role: "assistant", content: textContent("<think>First</think>") },
			{ id: 2, role: "user", content: textContent("Next") },
			{ id: 3, role: "assistant", content: textContent("<think>Second</think>") },
		])
		view = await renderUi(<MessageList {...props} />)
		expect(view.container.querySelectorAll(".activity-group")).toHaveLength(2)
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

	it("keeps history and reaction targets tied to the original transcript after windowing", async () => {
		const props = listProps(history(25))
		view = await renderUi(<MessageList {...props} />)
		act(() => view!.container.querySelector<HTMLElement>(".chat-message.assistant .chat-message-content")!.click())
		act(() => {
			const buttons = [
				...view!.container.querySelectorAll<HTMLButtonElement>('[aria-label="Message actions"] button'),
			]
			expect(buttons.some((button) => button.textContent === "Edit")).toBe(false)
			buttons.find((button) => button.textContent === "Revert")!.click()
			view!.container.querySelector<HTMLButtonElement>('[aria-label="heart"]')!.click()
		})
		expect(props.onRevert).toHaveBeenLastCalledWith(15)
		expect(props.onReact).toHaveBeenLastCalledWith(16, "heart")
		act(() =>
			[...view!.container.querySelectorAll<HTMLButtonElement>("button")]
				.find((button) => button.textContent?.trim() === "Load more")!
				.click(),
		)
		act(() => view!.container.querySelector<HTMLElement>(".chat-message.user .chat-message-content")!.click())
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
