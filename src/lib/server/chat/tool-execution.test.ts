import { beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { createRunToolExposure } from "./tool-exposure"
import { validateRecipe } from "../shortcodes/recipes"
import { executeToolCalls } from "./tool-execution"
import type { ToolExposure } from "./tool-exposure"
import type { ToolResult } from "../tools/types"

const mocks = vi.hoisted(() => ({
	emitChatActivity: vi.fn(),
	materializeToolResult: vi.fn(),
	getAsset: vi.fn(),
	getAssetDataUrl: vi.fn(),
}))

vi.mock("./assets", async (original) => ({
	...(await original<typeof import("./assets")>()),
	getAsset: mocks.getAsset,
	getAssetDataUrl: mocks.getAssetDataUrl,
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
}))

vi.mock("./tool-result-files", () => ({
	materializeToolResult: mocks.materializeToolResult,
}))

function toolCall(name: string): OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall {
	return {
		id: `call-${name}`,
		index: 0,
		type: "function",
		function: { name, arguments: "{}" },
	}
}

function exposure(input: { result?: string | ToolResult; discovery?: boolean; error?: Error } = {}): ToolExposure {
	return {
		visibleTools: () => [],
		isDiscoveryTool: () => input.discovery ?? false,
		execute: vi.fn(() => (input.error ? Promise.reject(input.error) : Promise.resolve(input.result ?? "ok"))),
	}
}

describe("executeToolCalls", () => {
	it("corrects the exact malformed display call from the chat without executing or advertising it", async () => {
		const toolExposure = createRunToolExposure({
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		toolExposure.setInlineActions!([
			{
				revision: "test",
				recipe: validateRecipe("display", {
					description: "Choose an outward display",
					has_content: true,
					content_required: false,
					tool_call: "display_set",
					props: {
						mode: { type: "string", default: "face" },
						asset_id: { type: "string", default: null, omit_if_default: true },
					},
				}),
			},
		])
		const execute = vi.spyOn(toolExposure, "execute").mockRejectedValue(new Error("Must not execute"))
		const dispatch = vi.spyOn(toolExposure, "dispatch").mockRejectedValue(new Error("Must not dispatch"))
		const call = toolCall('display mode="media" asset_id="1af617ee-001b-47cc-9993-825a6bdcb0ba"/')
		call.function!.arguments = "{broken JSON"
		const messages = await executeToolCalls({
			run: { id: "run" } as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [call],
			workspace: "/tmp",
			toolExposure,
		})
		expect(messages[0].content).toContain(
			'Write: <display mode="media" asset_id="1af617ee-001b-47cc-9993-825a6bdcb0ba"/>',
		)
		expect(messages[0].content).toContain("Nothing was executed")
		expect(execute).not.toHaveBeenCalled()
		expect(dispatch).not.toHaveBeenCalled()
		expect(toolExposure.visibleTools()).toHaveLength(1)
		expect(toolExposure.inlineActionCorrection!("display_set")).toBeUndefined()
	})

	it.each(["{broken JSON", '{"_execution":{"mode":"async"},"unrecognized":"value"}'])(
		"returns inline syntax without parsing or dispatching mistaken arguments %s",
		async (args) => {
			const toolExposure = exposure()
			toolExposure.dispatch = vi.fn()
			toolExposure.inlineActionCorrection = vi.fn(() => ({
				ok: false,
				text: "Nothing was executed. Use <illustration>your scene</illustration>.",
			}))
			const call = toolCall("image")
			call.function!.arguments = args
			const onParts = vi.fn<NonNullable<Parameters<typeof executeToolCalls>[0]["onParts"]>>()
			const messages = await executeToolCalls({
				run: { id: "run" } as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 0,
				toolCalls: [call],
				workspace: "/tmp",
				toolExposure,
				onParts,
			})
			expect(messages[0].content).toContain("Error: Nothing was executed. Use <illustration>")
			expect(toolExposure.dispatch).not.toHaveBeenCalled()
			expect(toolExposure.execute).not.toHaveBeenCalled()
			expect(onParts.mock.calls.flatMap(([parts]) => parts)).toContainEqual(
				expect.objectContaining({ type: "tool_result", isError: true }),
			)
		},
	)
	it("lets the inline interpreter reach a real backend with the same name", async () => {
		const toolExposure = exposure({ result: "real backend result" })
		toolExposure.inlineActionCorrection = vi.fn(() => ({ ok: false, text: "Native correction" }))
		const messages = await executeToolCalls({
			inlineAction: true,
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("edit_image")],
			workspace: "/tmp",
			toolExposure,
		})
		expect(toolExposure.inlineActionCorrection).not.toHaveBeenCalled()
		expect(toolExposure.execute).toHaveBeenCalledWith("edit_image", {})
		expect(messages[0].content).toBe("real backend result")
	})
	it("preserves verbatim memory input through the chat dispatch boundary", async () => {
		const toolExposure = exposure()
		const account = "I wrote ~/notes, @/memories and PLAYBOOK_CWD in my notebook."
		const call = toolCall("memory_create")
		call.function!.arguments = JSON.stringify({ action: "create", record: { title: "Memory", body: account } })
		await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [call],
			workspace: "/tmp",
			toolExposure,
		})
		expect(toolExposure.execute).toHaveBeenCalledWith("memory_create", {
			action: "create",
			record: { title: "Memory", body: account },
		})
	})
	it("passes the active output budget to the immediate saved-result reader", async () => {
		const toolExposure = exposure()
		toolExposure.dispatch = vi.fn().mockResolvedValue({ ok: true, text: "page" })
		await executeToolCalls({
			run: { id: "run", sessionId: "chat", assistantMessageId: 12 } as Parameters<
				typeof executeToolCalls
			>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("read_tool_result")],
			workspace: "/tmp",
			maxContextBytes: 7_812,
			toolExposure,
		})
		expect(toolExposure.dispatch).toHaveBeenCalledWith(
			"read_tool_result",
			{},
			"call-read_tool_result",
			expect.objectContaining({ sessionId: "chat", maxContextBytes: 7_812 }),
		)
	})
	it("emits a saved video in chat and supplies native video input to the next turn", async () => {
		mocks.getAsset.mockReturnValue({
			id: "video-1",
			filename: "video.mp4",
			mimeType: "video/mp4",
			url: "/api/assets/video-1",
			sizeBytes: 100,
		})
		mocks.getAssetDataUrl.mockResolvedValue("data:video/mp4;base64,frames")
		const onParts = vi.fn<NonNullable<Parameters<typeof executeToolCalls>[0]["onParts"]>>()
		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("generate_video")],
			workspace: "/tmp",
			toolExposure: exposure({
				result: { ok: true, text: "Done", attachments: [{ assetId: "video-1", alt: "Video" }] },
			}),
			onParts,
		})
		expect(onParts.mock.calls.flatMap(([parts]) => parts)).toContainEqual(
			expect.objectContaining({ type: "video", assetId: "video-1", mimeType: "video/mp4" }),
		)
		expect(messages[1].content).toContainEqual({
			type: "video_url",
			video_url: { url: "data:video/mp4;base64,frames" },
		})
	})
	beforeEach(() => {
		mocks.emitChatActivity.mockReset()
		mocks.getAsset.mockReset()
		mocks.getAssetDataUrl.mockReset().mockResolvedValue("data:image/png;base64,pixels")
		mocks.materializeToolResult.mockImplementation((input: { result: string }) => ({
			contextResult: input.result,
			file: null,
		}))
	})

	it.each(["null", "[]", '"command"', "42", "true"])(
		"rejects non-object arguments before tool dispatch (%s)",
		async (args) => {
			const toolExposure = exposure()
			const call = toolCall("run_shell")
			call.function!.arguments = args
			const messages = await executeToolCalls({
				run: {} as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 0,
				toolCalls: [call],
				workspace: "/tmp",
				toolExposure,
			})
			expect(toolExposure.execute).not.toHaveBeenCalled()
			expect(messages[0].content).toBe("Error: Tool arguments must be a JSON object")
		},
	)

	it("commits canonical image parts and feeds pixels to the next turn without encoding them as model text", async () => {
		mocks.getAsset.mockReturnValue({
			id: "asset-1",
			filename: "picture.png",
			mimeType: "image/png",
			url: "/api/assets/asset-1",
		})
		const onParts = vi.fn()
		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("generate_image")],
			workspace: "/tmp",
			toolExposure: exposure({
				result: {
					ok: true,
					text: "Generated.",
					attachments: [
						{ assetId: "asset-1", alt: "A picture", filename: "message-name.png" },
						{ assetId: "asset-1" },
					],
				},
			}),
			onParts,
		})
		expect(messages[0].content).toBe("Generated.")
		expect(messages).toHaveLength(2)
		expect(messages[1].role).toBe("user")
		expect(messages[1].content).toEqual(
			expect.arrayContaining([{ type: "image_url", image_url: { url: "data:image/png;base64,pixels" } }]),
		)
		expect(onParts.mock.calls[1][0]).toEqual([
			{ type: "tool_result", id: "call-generate_image", name: "generate_image", result: "Generated." },
			expect.objectContaining({
				type: "image",
				assetId: "asset-1",
				filename: "message-name.png",
				alt: "A picture",
				source: "tool",
			}),
		])
	})

	it.each([true, false])(
		"delivers canonical audio metadata and transcript even when playback fails (ok: %s)",
		async (ok) => {
			mocks.getAsset.mockReturnValue({
				id: "speech-1",
				filename: "speech.wav",
				mimeType: "audio/wav",
				url: "/api/assets/speech-1",
				sizeBytes: 100,
			})
			const onParts = vi.fn()
			await executeToolCalls({
				run: {} as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 0,
				toolCalls: [toolCall("generate_speech")],
				workspace: "/tmp",
				onParts,
				toolExposure: exposure({
					result: {
						ok,
						text: "Speech ready.",
						attachments: [{ assetId: "speech-1", transcript: "Hello" }, { assetId: "speech-1" }],
					},
				}),
			})
			expect(onParts.mock.calls[1][0]).toMatchObject([
				{
					type: "tool_result",
					result: ok ? "Speech ready." : "Error: Speech ready.",
					...(!ok ? { isError: true } : {}),
				},
				{
					type: "audio",
					assetId: "speech-1",
					mimeType: "audio/wav",
					filename: "speech.wav",
					transcript: "Hello",
					source: "tool",
				},
			])
		},
	)
	it.each([null, new Error("database unavailable")])(
		"preserves a successful image job when attachment lookup fails: %s",
		async (failure) => {
			mocks.getAsset.mockImplementation(() => {
				if (failure instanceof Error) throw failure
				return failure
			})
			const toolExposure = exposure({
				result: { ok: true, text: "Job job-1 completed.", attachments: [{ assetId: "asset-1" }] },
			})
			const onParts = vi.fn()
			const messages = await executeToolCalls({
				run: {} as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 0,
				toolCalls: [toolCall("generate_image")],
				workspace: "/tmp",
				toolExposure,
				onParts,
			})
			expect(messages[0].content).toContain("Job job-1 completed.")
			expect(messages[0].content).toContain("Do not generate a duplicate")
			expect(onParts.mock.calls[1][0]).toHaveLength(1)
			expect(onParts.mock.calls[1][0]).toMatchObject([{ type: "tool_result", result: messages[0].content }])
			expect(toolExposure.execute).toHaveBeenCalledOnce()
		},
	)

	it("keeps status tool traces visible", async () => {
		const onParts = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("presence_write")],
			workspace: "/tmp",
			toolExposure: exposure(),
			onParts,
		})

		expect(onParts.mock.calls[0][0]).toMatchObject([{ type: "tool_call", name: "presence_write" }])
		expect(onParts.mock.calls[1][0]).toMatchObject([{ type: "tool_result", name: "presence_write" }])
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-presence_write", content: "ok" }])
	})

	it("executes discovery tools without falling through to the operational registries", async () => {
		const toolExposure = exposure({ result: "Tool revealed", discovery: true })

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [{ ...toolCall("tools_list"), function: { name: "tools_list", arguments: '{"group":"web"}' } }],
			workspace: "/tmp",
			toolExposure,
		})

		expect(toolExposure.execute).toHaveBeenCalledWith("tools_list", { group: "web" })
		expect(messages[0].content).toBe("Tool revealed")
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(expect.anything(), "capability.discovery.started", {
			name: "tools_list",
			group: "web",
		})
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(expect.anything(), "capability.discovery.finished", {
			name: "tools_list",
			group: "web",
			error: undefined,
		})
	})

	it("emits canonical parts in exact execution chronology", async () => {
		const timeline: string[] = []

		await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("first"), toolCall("second")],
			workspace: "/tmp",
			toolExposure: exposure(),
			onParts: (parts) => {
				for (const part of parts)
					timeline.push(`part:${part.type}:${"name" in part ? part.name : part.assetId}`)
			},
		})

		expect(timeline).toEqual([
			"part:tool_call:first",
			"part:tool_result:first",
			"part:tool_call:second",
			"part:tool_result:second",
		])
	})

	it("refuses tools denied by the active permission profile", async () => {
		const onParts = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ error: new Error('Tool "run_shell" is denied for Autonomy.') }),
			onParts,
		})

		expect(messages[0].content).toContain('Tool "run_shell" is denied for Autonomy')
	})

	it("archives the complete tool result while returning a bounded model reference", async () => {
		const oversized = "x".repeat(70_000)
		const onParts = vi.fn()
		mocks.materializeToolResult.mockReturnValueOnce({
			contextResult: "Saved at @/tool-results/result.txt",
			file: { path: "@/tool-results/result.txt" },
		})
		const run = { sessionId: "s1", assistantMessageId: 42 } as Parameters<typeof executeToolCalls>[0]["run"]

		const messages = await executeToolCalls({
			run,
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ result: oversized }),
			onParts,
		})

		expect(mocks.materializeToolResult).toHaveBeenCalledWith({
			sessionId: "s1",
			messageId: 42,
			toolCallId: "call-run_shell",
			result: oversized,
		})
		expect(messages[0].content).toContain("Saved at @/tool-results/result.txt")
		expect(messages[0].content).not.toContain(oversized)
		const trace = JSON.stringify(onParts.mock.calls)
		expect(trace).not.toContain("Saved at @/tool-results/result.txt")
		expect(trace).toContain(oversized)
	})

	it("keeps the exact result inline when materialization itself fails", async () => {
		const exact = "completed side effect and returned this exact value"
		mocks.materializeToolResult.mockImplementationOnce(() => {
			throw new Error("storage unavailable")
		})
		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ result: exact }),
		})
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-run_shell", content: exact }])
	})
})

it("dispatches native and inline calls without an execution mode", async () => {
	const toolExposure = exposure()
	toolExposure.dispatch = vi.fn().mockResolvedValue({ ok: true, text: "Saved." })
	for (const inlineAction of [false, true]) {
		await executeToolCalls({
			inlineAction,
			run: { id: "run" } as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("write_file")],
			workspace: "/tmp",
			toolExposure,
		})
		expect(toolExposure.dispatch).toHaveBeenLastCalledWith(
			"write_file",
			inlineAction ? {} : {},
			"call-write_file",
			expect.objectContaining({ runId: "run" }),
		)
	}
})
