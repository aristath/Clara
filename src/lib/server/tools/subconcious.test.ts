import { afterEach, expect, it, vi } from "vitest"
import { callBuiltinTool, getBuiltinToolDefinitions } from "./registry"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { innerObservations, returnThought, thoughtState } from "../inner-voice/store"
import { isToolAllowed } from "@clara/shared"

afterEach(() => vi.unstubAllGlobals())

it("starts a full source-bound private session without running isolated text inference", async () => {
	const fetch = vi.fn()
	vi.stubGlobal("fetch", fetch)
	await runWithUserContext("user-1", async () => {
		fixtureSession(chatStore(), "native-subconscious")
		const messageId = chatStore().appendMessage("native-subconscious", "assistant", {
			version: 1,
			parts: [
				{
					type: "tool_call",
					id: "call_inner",
					name: "call_subconcious",
					args: { prompt: "Explore why this matters to me" },
				},
			],
		})!.id
		const ctx = { sessionId: "native-subconscious", messageId, invocationId: "run:call_inner" }
		const first = await callBuiltinTool("call_subconcious", { prompt: "Explore why this matters to me" }, ctx)
		expect(first).toMatchObject({
			ok: true,
			data: { status: "pending", session_id: expect.any(String) as unknown },
		})
		if (typeof first === "string" || !first?.data) throw new Error("Missing private session receipt")
		const id = String(first.data.session_id)
		expect(thoughtState(id)?.status).toBe("active")
		expect(chatStore("clara").session(id)).toBeTruthy()
		expect(await callBuiltinTool("call_subconcious", { prompt: "Explore why this matters to me" }, ctx)).toEqual(
			first,
		)
		returnThought(id, "Selected contribution")
		expect(innerObservations("native-subconscious")[0].content).toContain("Selected contribution")
		expect(thoughtState(id)?.status).toBe("returned")
		expect(fetch).not.toHaveBeenCalled()
	})
})
it("requires a real source conversation and hides recursive private-session creation", async () => {
	await expect(callBuiltinTool("call_subconcious", { prompt: "Hello" })).rejects.toThrow(/foreground/)
	for (const profile of ["inner_thought", "inner_autonomy", "playbooks"] as const)
		expect(isToolAllowed({}, profile, "call_subconcious")).toBe(false)
	const schema = getBuiltinToolDefinitions().find(
		(tool) => tool.type === "function" && tool.function.name === "call_subconcious",
	)
	expect(schema?.type === "function" && schema.function.parameters?.properties).toEqual({
		prompt: expect.any(Object) as unknown,
	})
})

it("does not create private work after cancellation or from a nonforeground tool context", async () => {
	await expect(
		callBuiltinTool("call_subconcious", { prompt: "Hello" }, { signal: AbortSignal.abort(new Error("cancelled")) }),
	).rejects.toThrow("cancelled")
	await expect(callBuiltinTool("call_subconcious", { prompt: "Hello" }, { profile: "playbooks" })).rejects.toThrow(
		"foreground",
	)
})
