// @vitest-environment jsdom
import { formatToolResultTrace, normalizeContent, textContent, type LocalChatMessage } from "@clara/shared"
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { MessageRow } from "./MessageRow"

function row(message: LocalChatMessage, overrides: Partial<Parameters<typeof MessageRow>[0]> = {}) {
	return (
		<MessageRow
			message={message}
			streaming={false}
			queued={false}
			editing={false}
			editable={false}
			editContent=""
			onEditContentChange={() => undefined}
			onStartEdit={() => undefined}
			onSaveEdit={() => undefined}
			onRevert={() => undefined}
			onCancelEdit={() => undefined}
			onReact={() => undefined}
			{...overrides}
		/>
	)
}

describe("chat/MessageRow", () => {
	let view: RenderResult | null = null
	afterEach(() => {
		view?.unmount()
		view = null
	})

	it("shows one compact image receipt with backend details collapsed, including historical async results", async () => {
		const parts = [
			{
				type: "tool_call",
				id: "sc-image",
				name: "run_playbook",
				args: {},
				shortcode: { name: "image", raw: "<image>A garden</image>", revision: "v1", notes: [] },
			},
			{
				type: "tool_result",
				id: "sc-image",
				name: "run_playbook",
				result: 'Tool job accepted.\n{"job_id":"job"}',
			},
			{
				type: "tool_result",
				id: "job-result:job",
				name: "run_playbook",
				result: "Background job job succeeded.\nImage saved",
			},
		]
		view = await renderUi(row({ role: "assistant", content: normalizeContent({ parts }) }))
		const summaries = [...view.container.querySelectorAll(".tool-details")].map((s) => s.textContent)
		expect(summaries).toEqual(["<image> ✓"])
		expect(view.container.querySelector(".tool-details")?.getAttribute("aria-expanded")).toBe("false")
		expect(view.container.querySelector("pre")).toBeNull()
		await act(async () => {
			view!.container.querySelector<HTMLButtonElement>(".tool-details")!.click()
			await Promise.resolve()
		})
		expect(document.body.querySelector(".tool-receipt-panel pre")?.textContent).toContain("run_playbook")
	})
	it("joins prose around sounds across hidden receipts, preserving paragraph boundaries", async () => {
		const sound = {
			type: "tool_call",
			id: "sound",
			name: "play_sfx",
			args: { sequence: "laugh" },
			shortcode: { name: "sfx", raw: "<sfx>laugh</sfx>", revision: "v1", notes: [] },
		}
		const receipt = {
			type: "tool_result",
			id: "sound",
			name: "play_sfx",
			result: "Done",
			shortcode: { name: "sfx", callId: "sound", status: "completed" },
		}
		view = await renderUi(
			row({
				role: "assistant",
				content: normalizeContent({
					parts: [
						{ type: "text", text: "# Heading\n\nFirst paragraph.\n\nHere is **a sound** " },
						sound,
						{ type: "text", text: " and mo" },
						receipt,
						{ type: "text", text: "re prose.\n\nAnother paragraph." },
					],
				}),
			}),
		)
		expect(view.container.querySelector("h1")?.textContent).toBe("Heading")
		expect(view.container.querySelector("strong")?.textContent).toBe("a sound")
		expect(view.container.querySelectorAll(".sfx-play-button")).toHaveLength(1)
		expect(view.container.querySelector(".markdown-segments, .text, .inline-flow")).toBeNull()
		expect(view.container.querySelectorAll("p")).toHaveLength(3)
		expect(view.container.querySelector(".sfx-play-button")?.parentElement?.tagName).toBe("P")
		expect(view.container.querySelector(".sfx-play-button")?.parentElement?.textContent).toContain(
			" and more prose.",
		)
	})

	it("keeps explicit newlines around a sound instead of joining separate lines", async () => {
		view = await renderUi(
			row({
				role: "assistant",
				content: normalizeContent({
					parts: [
						{ type: "text", text: "Before\n\n" },
						{
							type: "tool_call",
							id: "sound",
							name: "play_sfx",
							args: { sequence: "laugh" },
							shortcode: { name: "sfx", raw: "<sfx>laugh</sfx>", revision: "v1", notes: [] },
						},
						{ type: "text", text: "\n\nAfter" },
					],
				}),
			}),
		)
		expect(view.container.querySelector(".inline-flow")).toBeNull()
		expect(view.container.querySelectorAll("p")).toHaveLength(3)
	})

	it.each([
		"sfx",
		"presence",
		"remember",
		"image",
		"edit_image",
		"video",
		"inner-thought",
		"rest",
		"bring-forward",
		"terminate-session",
		"custom-action",
	])("keeps %s inside the shared Markdown flow", async (name) => {
		const call = {
			type: "tool_call",
			id: "action",
			name: name === "sfx" ? "play_sfx" : "backend",
			args: { sequence: "laugh" },
			shortcode: { name, raw: `<${name}>example</${name}>`, revision: "test", notes: [] },
		}
		view = await renderUi(
			row({
				role: "assistant",
				content: normalizeContent({
					parts: [
						{ type: "text", text: "Before " },
						call,
						{
							type: "tool_result",
							id: "action",
							name: call.name,
							result: "Done",
							shortcode: { name, callId: "action", status: "completed" },
						},
						{ type: "text", text: " after." },
					],
				}),
			}),
		)
		const prose = view.container.querySelector(".chat-message-content.markdown-content")!
		expect(prose).toBeTruthy()
		expect(prose.querySelectorAll(".markdown-content")).toHaveLength(0)
		expect(prose.querySelector(name === "sfx" ? ".sfx-play-button" : ".shortcode-details")).toBeTruthy()
		expect(prose.querySelectorAll(":scope > p")).toHaveLength(1)
		expect(prose.querySelector(".tool-details, .sfx-play-button")?.parentElement).toBe(prose.querySelector("p"))
		expect(prose.querySelector(".markdown-segments, .text")).toBeNull()
	})

	it("shows a compact pending receipt before a shortcode result arrives", async () => {
		view = await renderUi(
			row(
				{
					role: "assistant",
					content: normalizeContent({
						parts: [
							{
								type: "tool_call",
								id: "sc-image",
								name: "run_playbook",
								args: {},
								shortcode: { name: "image", raw: "<image>A garden</image>", revision: "v1", notes: [] },
							},
						],
					}),
				},
				{ streaming: true },
			),
		)
		expect(view.container.querySelector(".tool-details")?.textContent).toBe("<image> pending")
	})
	it("renders assistant markdown and a reaction row for a saved reply", async () => {
		const message: LocalChatMessage = { id: 7, role: "assistant", content: normalizeContent("Hello **there**") }
		view = await renderUi(row(message))
		expect(view.container.querySelector(".markdown-content")?.innerHTML).toContain("<strong>there</strong>")
		expect(view.container.querySelector('button[aria-label="heart"]')).toBeTruthy()
	})

	it("shows a running tool without requiring its disclosure to be opened", async () => {
		view = await renderUi(
			row(
				{
					role: "assistant",
					content: normalizeContent({
						parts: [{ type: "tool_call", id: "call", name: "spawn_agent", args: {} }],
					}),
				},
				{ streaming: true },
			),
		)
		expect(view.container.querySelector('span[aria-label="Tool status"]')?.textContent).toContain("running")
		expect(view.container.querySelector(".tool-details")?.getAttribute("aria-expanded")).toBe("false")
	})

	it("shows pending background work and its final outcome on the original tool call", async () => {
		const parts = [
			{ type: "tool_call", id: "call", name: "generate_video", args: {} },
			{ type: "tool_result", id: "call", name: "generate_video", result: 'Tool job accepted.\n{"job_id":"job"}' },
		]
		view = await renderUi(row({ role: "assistant", content: normalizeContent({ parts }) }))
		expect(view.container.querySelector('span[aria-label="Tool status"]')?.textContent).toContain(
			"background pending",
		)
		view.unmount()
		view = await renderUi(
			row({
				role: "assistant",
				content: normalizeContent({
					parts: [
						...parts,
						{
							type: "tool_result",
							id: "job-result:job",
							name: "generate_video",
							result: "Background job job failed.",
							isError: true,
						},
					],
				}),
			}),
		)
		expect(view.container.querySelector('span[aria-label="Tool status"]')?.textContent).toContain("failed")
	})

	it("renders headings, lists, fenced code and collapsible reasoning as Markdown", async () => {
		view = await renderUi(
			row({
				role: "assistant",
				content: textContent(
					"<think>**Plan**</think># Heading\n\n- first\n- second\n\n```ts\nconst value = 1\n```",
				),
			}),
		)
		expect(view.container.querySelector("h1")?.textContent).toBe("Heading")
		expect(view.container.querySelectorAll("li")).toHaveLength(2)
		expect(view.container.querySelector("pre code.language-ts")?.textContent).toContain("const value = 1")
		expect(view.container.querySelector("details strong")?.textContent).toBe("Plan")
		expect(view.container.querySelector("details")?.open).toBe(false)
	})

	it("renders structured tool calls and results as collapsed code disclosures", async () => {
		const message: LocalChatMessage = {
			id: 8,
			role: "assistant",
			content: {
				version: 2,
				parts: [
					{ type: "text", text: "Checking now." },
					{ type: "tool_call", id: "call-1", name: "search", args: '{"query":"clara","limit":5}' },
					{ type: "tool_result", id: "call-1", name: "search", result: '{"matches":2}' },
				],
			},
		}
		view = await renderUi(row(message))

		const disclosures = [...view.container.querySelectorAll(".structured-tool-details")]
		expect(disclosures).toHaveLength(2)
		expect(disclosures.every((details) => details.getAttribute("aria-expanded") === "false")).toBe(true)
		expect(disclosures.map((details) => details.textContent)).toEqual([
			"Tool call: search · completed",
			"Tool result: search",
		])
		await act(async () => {
			;(disclosures[0] as HTMLButtonElement).click()
			await Promise.resolve()
		})
		expect(document.body.querySelector(".tool-receipt-panel code")?.textContent).toBe(
			'{\n    "query": "clara",\n    "limit": 5\n}',
		)
		await act(async () => {
			;(disclosures[0] as HTMLButtonElement).click()
			;(disclosures[1] as HTMLButtonElement).click()
			await Promise.resolve()
		})
		expect(document.body.querySelector(".tool-receipt-panel code")?.textContent).toBe('{\n    "matches": 2\n}')
	})

	it("keeps all reasoning around a historical tool trace inside the Thinking disclosure", async () => {
		view = await renderUi(
			row({
				role: "assistant",
				content: textContent(
					`<think>Private before${formatToolResultTrace("search", "ok")}**Private after**</think>Public answer`,
				),
			}),
		)
		const thinking = view.container.querySelector("details")
		expect(thinking?.querySelector("summary")?.textContent).toBe("Thinking")
		expect(thinking?.textContent).toContain("Private after")
		expect(thinking?.querySelector("strong")?.textContent).toBe("Private after")
		expect(thinking?.open).toBe(false)
		expect(
			[...view.container.querySelectorAll(".markdown-content > p")]
				.map((el) => el.textContent)
				.join("")
				.trim(),
		).toBe("Public answer")
	})

	it("uses the ordered trace once when stored structured tools duplicate it", async () => {
		const trace = (kind: "call" | "result", detail: string) =>
			`<!-- clara-tool-trace:start -->\nTool ${kind}: \`search\`\n\n\`\`\`text\n${detail}\n\`\`\`\n<!-- clara-tool-trace:end -->`
		const message: LocalChatMessage = {
			id: 10,
			role: "assistant",
			content: {
				version: 2,
				parts: [
					{
						type: "text",
						text: `<think>planning</think>Before${trace("call", "query")}Between${trace("result", "answer")}After`,
					},
					{ type: "tool_call", id: "call-1", name: "search", args: "query" },
					{ type: "tool_result", id: "call-1", name: "search", result: "answer" },
				],
			},
		}
		view = await renderUi(row(message))

		expect(view.container.querySelectorAll(".structured-tool-details")).toHaveLength(2)
		const disclosures = [...view.container.querySelectorAll("details > summary, .tool-details")]
		expect(disclosures.map((details) => details.textContent)).toEqual([
			"Thinking",
			"Tool call: search · completed",
			"Tool result: search",
		])
		expect(view.container.querySelector(".chat-message-content")?.textContent).toMatch(
			/planning.*Before.*Tool call: search.*Between.*Tool result: search.*After/s,
		)
	})

	it("renders canonical structured parts in stored chronological order", async () => {
		const message: LocalChatMessage = {
			id: 11,
			role: "assistant",
			content: {
				version: 2,
				parts: [
					{ type: "text", text: "<think>planning</think>Before" },
					{ type: "tool_call", id: "call-1", name: "search", args: "query" },
					{ type: "text", text: "Between" },
					{ type: "tool_result", id: "call-1", name: "search", result: "answer" },
					{ type: "text", text: "After" },
				],
			},
		}
		view = await renderUi(row(message))

		const content = view.container.querySelector(".chat-message-content")
		expect(content?.textContent).toMatch(
			/planning.*Before.*Tool call: search.*Between.*Tool result: search.*After/s,
		)
	})

	it("renders external phone context as a collapsed provenance disclosure", async () => {
		const message: LocalChatMessage = {
			id: 9,
			role: "user",
			content: {
				version: 3,
				parts: [
					{ type: "text", text: "What am I looking at?" },
					{
						type: "external_context",
						source: "android_assist",
						label: "Firefox",
						packageName: "org.mozilla.firefox",
						uri: "https://example.test",
						text: "Visible page text",
						capturedAt: 1234,
						untrusted: true,
					},
				],
			},
		}
		view = await renderUi(row(message))

		const disclosure = view.container.querySelector("details.external-context-details")
		expect(disclosure).toBeTruthy()
		expect(disclosure?.hasAttribute("open")).toBe(false)
		expect(disclosure?.querySelector("summary")?.textContent).toBe("Screen context from Firefox")
		expect(disclosure?.querySelector("pre")?.textContent).toBe("Visible page text")
		expect(view.container.textContent).toContain("What am I looking at?")
	})

	it("renders an editor with Resend when a user message is being edited", async () => {
		const onSaveEdit = vi.fn()
		const message: LocalChatMessage = { id: 3, role: "user", content: textContent("draft") }
		view = await renderUi(row(message, { editing: true, editContent: "draft", onSaveEdit }))
		const resend = [...view.container.querySelectorAll("button")].find((b) => b.textContent?.includes("Resend"))
		expect(resend).toBeTruthy()
		resend?.click()
		expect(onSaveEdit).toHaveBeenCalledOnce()
	})
})
