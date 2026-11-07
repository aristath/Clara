import { contextPNGURL, seedContextImage } from "./media-context-test-support"
import { saveAssetBuffer } from "./assets"
import { renameSync } from "node:fs"
import { join } from "node:path"
import { userDataDir } from "../core/users"
import { domainTransport } from "../core/domain-client"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { executeToolCalls } from "./tool-execution"
import type { ToolExposure } from "./tool-exposure"
import type { ToolResult } from "../tools/types"

const mocks = vi.hoisted(() => ({
	emitChatActivity: vi.fn(),
	materializeToolResult: vi.fn(),
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
}))

vi.mock("./tool-result-files", async (original) => ({
	...(await original<typeof import("./tool-result-files")>()),
	materializeToolResult: mocks.materializeToolResult,
}))

beforeAll(async () => {
	await seedContextImage("asset-1")
	await saveAssetBuffer(Buffer.from("frames"), { id: "video-1", filename: "video.mp4", mimeType: "video/mp4" })
	await saveAssetBuffer(Buffer.from("speech"), { id: "speech-1", filename: "speech.wav", mimeType: "audio/wav" })
})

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
	it("preserves verbatim memory input through the chat dispatch boundary", async () => {
		const toolExposure = exposure()
		const account = "I wrote ~/notes, @/memories and PLAYBOOK_CWD in my notebook."
		const call = toolCall("mcp__songya__save_memory")
		call.function!.arguments = JSON.stringify({ text: account, entities: ["Notebook"] })
		await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [call],
			workspace: "/tmp",
			toolExposure,
		})
		expect(toolExposure.execute).toHaveBeenCalledWith("mcp__songya__save_memory", {
			text: account,
			entities: ["Notebook"],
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
			video_url: { url: `data:video/mp4;base64,${Buffer.from("frames").toString("base64")}` },
		})
	})
	beforeEach(() => {
		mocks.emitChatActivity.mockReset()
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
			expect.arrayContaining([{ type: "image_url", image_url: { url: contextPNGURL } }]),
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
	it.each(["missing", "unavailable"])(
		"preserves a successful image job when attachment lookup fails: %s",
		async (failure) => {
			const toolExposure = exposure({
				result: {
					ok: true,
					text: "Job job-1 completed.",
					attachments: [{ assetId: failure === "missing" ? "missing-asset" : "asset-1" }],
				},
			})
			const onParts = vi.fn()
			const directory = join(userDataDir(), "assets")
			if (failure === "unavailable") renameSync(directory, directory + ".held")
			try {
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
			} finally {
				if (failure === "unavailable") renameSync(directory + ".held", directory)
			}
		},
	)

	it("preserves the accepted outcome when the attachment transport loses its reply", async () => {
		const lost = vi.spyOn(domainTransport, "async").mockRejectedValueOnce(new Error("Attachment reply lost"))
		const toolExposure = exposure({
			result: { ok: true, text: "Accepted once", attachments: [{ assetId: "asset-1" }] },
		})
		const onParts = vi.fn()
		try {
			const messages = await executeToolCalls({
				run: {} as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 0,
				toolCalls: [toolCall("generate_image")],
				workspace: "/tmp",
				toolExposure,
				onParts,
			})
			expect(messages[0].content).toBe(
				"Accepted once\nAttachment asset-1 was saved, but its chat attachment is unavailable. Do not generate a duplicate automatically.",
			)
			expect(onParts.mock.calls[1][0]).toEqual([
				{ type: "tool_result", id: "call-generate_image", name: "generate_image", result: messages[0].content },
			])
			expect(toolExposure.execute).toHaveBeenCalledOnce()
		} finally {
			lost.mockRestore()
		}
	})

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

it("dispatches native calls without an execution mode", async () => {
	const toolExposure = exposure()
	toolExposure.dispatch = vi.fn().mockResolvedValue({ ok: true, text: "Saved." })
	await executeToolCalls({
		run: { id: "run" } as Parameters<typeof executeToolCalls>[0]["run"],
		requestIndex: 0,
		toolCalls: [toolCall("write_file")],
		workspace: "/tmp",
		toolExposure,
	})
	expect(toolExposure.dispatch).toHaveBeenLastCalledWith(
		"write_file",
		{},
		"call-write_file",
		expect.objectContaining({ runId: "run" }),
	)
})

it.each([true, false, undefined])(
	"acknowledges a raw immediate result only after explicit publication: %s",
	async (published) => {
		mocks.materializeToolResult.mockReturnValue({ contextResult: "Captured" })
		const toolExposure = exposure()
		toolExposure.dispatch = vi.fn().mockResolvedValue("Captured")
		let captured = false
		toolExposure.acknowledge = vi.fn().mockImplementation(() => {
			expect(captured).toBe(true)
			return Promise.resolve()
		})
		await executeToolCalls({
			run: { id: "actual-run", sessionId: "actual-chat", assistantMessageId: 12 } as Parameters<
				typeof executeToolCalls
			>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("read_tool_result")],
			workspace: "/tmp",
			toolExposure,
			onParts: (parts) => {
				if (parts.some((part) => part.type === "tool_result")) {
					captured = true
					return published
				}
			},
		})
		if (published === true)
			expect(toolExposure.acknowledge).toHaveBeenCalledExactlyOnceWith(
				"read_tool_result",
				"call-read_tool_result",
				{ runId: "actual-run", sessionId: "actual-chat", messageId: 12, workspace: "/tmp" },
			)
		else expect(toolExposure.acknowledge).not.toHaveBeenCalled()
	},
)
