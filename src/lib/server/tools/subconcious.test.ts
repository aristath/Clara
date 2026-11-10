import { afterEach, expect, it, vi } from "vitest"
import { getBuiltinToolDefinitions } from "./registry"
import { callTestTool as callBuiltinTool } from "./native-tool-test-support"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { innerObservations, returnThought, thoughtState } from "../inner-voice/store.test-support"
import { permittedTools } from "./permissions"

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
					name: "inner_thought_start",
					args: { content: "Explore why this matters to me" },
				},
			],
		})!.id
		const ctx = { sessionId: "native-subconscious", messageId, invocationId: "run:call_inner" }
		const first = await callBuiltinTool("inner_thought_start", { content: "Explore why this matters to me" }, ctx)
		expect(first).toMatchObject({
			ok: true,
			data: { status: "pending", session_id: expect.any(String) as unknown },
		})
		if (typeof first === "string" || !first?.data) throw new Error("Missing private session receipt")
		const id = String(first.data.session_id)
		expect(thoughtState(id)?.status).toBe("active")
		expect(chatStore("clara").session(id)).toBeTruthy()
		expect(
			await callBuiltinTool("inner_thought_start", { content: "Explore why this matters to me" }, ctx),
		).toEqual(first)
		returnThought(id, "Selected contribution")
		expect(innerObservations("native-subconscious")[0].content).toContain("Selected contribution")
		expect(thoughtState(id)?.status).toBe("returned")
		expect(fetch).not.toHaveBeenCalled()
	})
})
it("requires a real source conversation and hides recursive private-session creation", async () => {
	await expect(callBuiltinTool("inner_thought_start", { content: "Hello" })).rejects.toThrow(/foreground/)
	for (const profile of ["inner_thought", "inner_autonomy", "playbooks"] as const)
		expect(permittedTools({ profile, settings: {} }, ["inner_thought_start"])).toEqual([])
	const schema = getBuiltinToolDefinitions().find(
		(tool) => tool.type === "function" && tool.function.name === "inner_thought_start",
	)
	expect(schema?.type === "function" && schema.function.parameters?.properties).toEqual({
		content: expect.any(Object) as unknown,
	})
})

it("does not create private work after cancellation or from a nonforeground tool context", async () => {
	await expect(
		callBuiltinTool(
			"inner_thought_start",
			{ content: "Hello" },
			{ signal: AbortSignal.abort(new Error("cancelled")) },
		),
	).rejects.toThrow("cancelled")
	await expect(
		callBuiltinTool("inner_thought_start", { content: "Hello" }, { profile: "playbooks" }),
	).rejects.toThrow("foreground")
})
