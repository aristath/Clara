import { afterEach, expect, it, vi } from "vitest"
import { mkdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { SHARED_DIR } from "../core/paths"
import { contextPNG, seedContextImage } from "../chat/media-context-test-support"
import * as speech from "../integrations/tts"
import { getAssetLocalPath, saveAssetBuffer, deleteAsset } from "../chat/assets"
import { normalizeContent } from "@clara/shared"
import { chatStore, FileChatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun, type ChatRun } from "../chat/run-state"
import { createRunToolExposure } from "../chat/tool-exposure"
import { executeToolCalls } from "../chat/tool-execution"
import { runWithUserContext } from "../core/users"
import { presenceStore, PresenceStore } from "../presence/store"
import { thoughtState } from "../inner-voice/store"
import * as display from "../display/client"
import { stopToolJobs } from "./jobs/service"
import { callTestTool, settleTestTools } from "./native-tool-test-support"
import type { ToolResult } from "./types"

afterEach(async () => {
	await stopToolJobs()
	vi.restoreAllMocks()
})

it("lets the primary profile manage visible Clara expressions while excluding other profiles", async () => {
	const expression = await runWithUserContext("clara", () =>
		saveAssetBuffer(Buffer.from("png"), {
			filename: "expression.png",
			mimeType: "image/png",
			source: "tool",
			provenance: { tool: "generate_image" },
		}),
	)
	const call = (name: string, args: Record<string, unknown>, user: string) =>
		runWithUserContext(user, () => callTestTool(name, args)) as Promise<ToolResult>
	try {
		expect(
			(await call("media_update", { id: expression.id, description: "A shared expression" }, "user-1"))
				.ok,
		).toBe(true)
		expect((await call("media_update", { id: expression.id, description: "Not mine" }, "user-2")).ok).toBe(false)
		expect((await call("media_get", { id: expression.id, fields: ["description"] }, "clara")).data).toEqual(
			{ description: "A shared expression" },
		)
	} finally {
		await settleTestTools()
		await runWithUserContext("clara", () => deleteAsset(expression.id))
	}
})

function exposure(run: ChatRun, profile: "chat" | "inner_thought" | "inner_autonomy" = "chat") {
	return createRunToolExposure({
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
		toolContext: { sessionId: run.sessionId },
		permissionScope: { profile, settings: {}, sessionId: run.sessionId },
		signal: run.abort.signal,
	})
}
function invoke(
	run: ChatRun,
	toolExposure: ReturnType<typeof exposure>,
	name: string,
	args: Record<string, unknown>,
	id = name,
) {
	return executeToolCalls({
		run,
		toolExposure,
		requestIndex: 0,
		workspace: "/tmp",
		onParts: async (parts) => await emitRunParts(run, parts),
		toolCalls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
	})
}
function names(tools: ReturnType<typeof exposure>) {
	return tools.visibleTools().flatMap((tool) => (tool.type === "function" ? [tool.function.name] : []))
}
async function runIn(sessionId: string) {
	fixtureSession(chatStore(), sessionId)
	return await createPersistentChatRun(sessionId)
}

it("makes permitted expression tools available directly with complete schemas", async () => {
	const run = await runIn("native-expression-schemas")
	try {
		const tools = exposure(run)
		expect(names(tools)).toEqual([
			"tools_list",
			"presence_write",
			"display_status",
			"display_set",
			"display_attention",
			"generate_image",
			"edit_image",
		])
		for (const [name, fields] of Object.entries({
			presence_write: ["text"],
			display_set: ["mode", "expression", "text", "asset_id", "brightness"],
			display_attention: ["message", "light", "vibrate", "sound", "speak", "instructions", "chat_id"],
		})) {
			const definition = tools
				.visibleTools()
				.find((tool) => tool.type === "function" && tool.function.name === name)!
			if (definition.type !== "function") throw new Error("Missing schema")
			expect(definition.function.description).toBeTruthy()
			expect(Object.keys(definition.function.parameters!.properties!)).toEqual(fields)
		}
	} finally {
		await finishRun(run, "done")
	}
})

it("saves native presence once, retains its timestamp after reopen, and isolates another profile", async () => {
	await runWithUserContext("native-presence-owner", async () => {
		const run = await runIn("native-presence-state")
		try {
			const tools = exposure(run),
				text = "A private state carried into the next generation."
			const first = await invoke(run, tools, "presence_write", { text }, "presence-once")
			expect(first[0].content).toContain("Presence saved.")
			const entry = presenceStore().list().entries[0]
			await invoke(run, tools, "presence_write", { text }, "presence-once")
			await invoke(run, tools, "presence_write", { text }, "presence-again")
			expect(new PresenceStore(presenceStore().directory).list().entries).toEqual([entry])
			runWithUserContext("another-presence-owner", () => {
				expect(presenceStore().list().entries).toEqual([])
			})
		} finally {
			await finishRun(run, "done")
		}
	})
})

it("forwards every native display and attention control without claiming acknowledgement", async () => {
	const status: display.DisplayStatus = {
		online: true,
		mode: "face",
		expression: "calm",
		text: "Chosen words",
		availability: "available",
		brightness: 0.4,
		attention: { id: "attention", message: "Chosen words", acknowledged: false },
		audio_playing: false,
	}
	const send = vi.spyOn(display, "sendDisplayRequest").mockResolvedValue(status)
	const prepare = vi
		.spyOn(speech, "prepareSpeech")
		.mockResolvedValue({ input: "Chosen words", mode: "custom", language: "English", instructions: "Warm" })
	const spoken = vi.spyOn(display, "playSpeechOnDisplay").mockResolvedValue({ request_id: "original-speech" })
	await seedContextImage("saved-media")
	fixtureSession(chatStore(), "public-chat")
	mkdirSync(SHARED_DIR, { recursive: true })
	const run = await runIn("native-phone-controls")
	try {
		const tools = exposure(run)
		const args = {
			mode: "media",
			expression: "happy",
			text: "Chosen words",
			asset_id: "saved-media",
			brightness: 0.4,
		}
		await invoke(run, tools, "display_set", args)
		expect(send).toHaveBeenCalledExactlyOnceWith(
			{
				kind: "display-request",
				path: "/display",
				method: "POST",
				timeoutMs: 120000,
				file: {
					path: getAssetLocalPath("saved-media"),
					size: contextPNG.length,
					mime: "image/png",
					metadata: { ...args, mime: "image/png" },
				},
			},
			expect.any(AbortSignal),
		)
		const cues = {
			message: "Chosen words",
			light: false,
			vibrate: true,
			sound: false,
			speak: true,
			instructions: "Warm",
			chat_id: "public-chat",
		}
		const result = await invoke(run, tools, "display_attention", cues)
		expect(send).toHaveBeenCalledTimes(2)
		const link = JSON.parse(readFileSync(join(SHARED_DIR, "phone-display-link.json"), "utf8")) as {
			link: string
			id: string
		}
		expect(link.id).toBe(cues.chat_id)
		expect(send).toHaveBeenLastCalledWith(
			{
				kind: "display-request",
				path: "/attention",
				method: "POST",
				timeoutMs: 15000,
				body: {
					message: cues.message,
					light: cues.light,
					vibrate: cues.vibrate,
					sound: cues.sound,
					link_id: link.link,
				},
			},
			expect.any(AbortSignal),
		)
		expect(prepare).toHaveBeenCalledExactlyOnceWith(
			{ input: cues.message, mode: "custom", language: "English", instructions: cues.instructions },
			expect.any(AbortSignal),
		)
		expect(spoken).toHaveBeenCalledExactlyOnceWith(
			{
				text: cues.message,
				input: cues.message,
				mode: "custom",
				language: "English",
				instructions: cues.instructions,
			},
			expect.any(AbortSignal),
		)
		expect(result[0].content).toContain("does not mean it was noticed")
	} finally {
		await finishRun(run, "done")
	}
})

it("does not publish a cancelled native phone request", async () => {
	const attention = vi.spyOn(display, "sendDisplayRequest")
	const run = await runIn("native-phone-cancel")
	try {
		const tools = exposure(run)
		run.abort.abort()
		await invoke(run, tools, "display_attention", { message: "Must not be sent" })
		expect(attention).not.toHaveBeenCalled()
	} finally {
		await finishRun(run, "cancelled")
	}
})

it("ends and archives a native private thought with no argument or returned contribution", async () => {
	await runWithUserContext("user-1", async () => {
		const origin = await runIn("native-ending-source")
		let id = ""
		try {
			await invoke(origin, exposure(origin), "inner_thought_start", { content: "A private thought to follow." })
			id = chatStore("clara")
				.sessions()
				.find((session) => thoughtState(session.id)?.source.sessionId === origin.sessionId)!.id
		} finally {
			await finishRun(origin, "done")
		}
		await runWithUserContext("clara", async () => {
			const run = await createPersistentChatRun(id)
			try {
				const tools = exposure(run, "inner_thought")
				expect(names(tools)).toContain("inner_thought_terminate")
				expect(names(tools)).not.toContain("display_attention")
				const result = await invoke(run, tools, "inner_thought_terminate", {})
				expect(result[0].content).toContain("Private thought session archived.")
				expect(thoughtState(id)?.status).toBe("terminated")
				expect(new FileChatStore(chatStore().directory, "clara", false).session(id)?.archived_at).toBeTypeOf(
					"number",
				)
			} finally {
				await finishRun(run, "done")
			}
		})
		expect(
			chatStore()
				.messages(origin.sessionId)
				.flatMap((message) => normalizeContent(message.content).parts)
				.filter((part) => part.type === "text")
				.map((part) => part.text)
				.join(" "),
		).not.toContain("A private thought to follow.")
	})
})
