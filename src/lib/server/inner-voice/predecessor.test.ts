import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { normalizeContent } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext } from "../core/users"
import { innerVoiceTools } from "../tools/inner-voice"
import { innerObservations, returnThought, sourcePrompt, startThought, thoughtState, updateThought } from "./store"

it("preserves the captured TypeScript private-thought lifecycle and canonical files", async () => {
	let now = 1700000000000
	const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
	const results: { name: string; value?: unknown; error?: string }[] = []
	async function save(name: string, action: () => unknown) {
		try {
			const value = await action()
			results.push({ name, value: JSON.parse(JSON.stringify(value ?? null)) })
		} catch (error) {
			results.push({ name, error: error instanceof Error ? error.message : String(error) })
		}
	}
	const source = chatStore("user-1"),
		privateFiles = chatStore("clara")
	const text = "  A thought café α🐶\nwith its original formatting.  "
	fixtureSession(source, "source", "Original conversation", now)
	source.appendMessage("source", "user", normalizeContent("Private surrounding context."))
	const message = source.appendMessage("source", "assistant", {
		version: 1,
		parts: [
			{
				type: "tool_call",
				id: "sc_capture",
				name: "inner_thought_start",
				args: JSON.stringify({ content: text }),
			},
		],
	})!
	const ctx = { sessionId: "source", messageId: message.id, invocationId: "run:sc_capture" }
	let id = ""
	await save("invalid start", () => runWithUserContext("user-1", () => startThought(text, {})))
	await save("create", () => runWithUserContext("user-1", () => (id = startThought(text, ctx))))
	await save("repeat invocation", () => runWithUserContext("user-1", () => startThought(text, ctx)))
	await save("initial state", () => thoughtState(id))
	await save("bound prompt", () => sourcePrompt(thoughtState(id)!.source))
	await save("initial observations", () => innerObservations("source", source))
	const sourceTool = innerVoiceTools.find((tool) => tool.name === "inner_thought_source")!
	await save("bound source context", () =>
		runWithUserContext("clara", () => sourceTool.execute({}, { profile: "inner_thought", sessionId: id })),
	)
	now += 1000
	await save("pause", () =>
		updateThought(id, {
			status: "paused",
			repetitions: 3,
			failures: 1,
			pauseReason: "Repeated identical or empty generations",
		}),
	)
	await save("paused state", () => thoughtState(id))
	const sessions = innerVoiceTools.find((tool) => tool.name === "inner_thought_sessions")!
	await save("list paused", () =>
		runWithUserContext("clara", () => sessions.execute({}, { profile: "inner_autonomy" })),
	)
	now += 1000
	await save("resume", () =>
		runWithUserContext("clara", () => sessions.execute({ session_id: id }, { profile: "inner_autonomy" })),
	)
	await save("resumed state", () => thoughtState(id))
	await save("resume active error", () =>
		runWithUserContext("clara", () => sessions.execute({ session_id: id }, { profile: "inner_autonomy" })),
	)
	source.appendMessage("source", "user", normalizeContent("A later delivery anchor."))
	now += 1000
	await save("return", () => returnThought(id, "Selected reflection only."))
	await save("repeat return", () => returnThought(id, "Must not replace accepted reflection."))
	await save("returned state", () => thoughtState(id))
	await save("returned observations", () => innerObservations("source", source))
	await save("list after return", () =>
		runWithUserContext("clara", () => sessions.execute({}, { profile: "inner_autonomy" })),
	)
	const files: Record<string, string> = {}
	for (const [user, store] of [
		["user-1", source],
		["clara", privateFiles],
	] as const)
		for (const row of store.sessions()) files[user + "/" + row.id] = readFileSync(store.path(row.id), "utf8")
	clock.mockRestore()
	const actual = { results, files }
	const path = join(process.cwd(), "packages/conversations/testdata/inner-thought-predecessor.json")
	const expected = JSON.parse(readFileSync(path, "utf8")) as typeof actual
	// Main's approved shortcode retirement changes this guidance only. Keep
	// the actual predecessor fixture intact and compare every other result/byte.
	const invalid = expected.results.find((row) => row.name === "invalid start")!
	expect(invalid.error).toBe(
		"Put an inner thought aside from a foreground conversation using <inner-thought>your thought</inner-thought>.",
	)
	invalid.error =
		"Private thoughts require a foreground conversation and the runtime identity of their source response."
	expect(actual).toEqual(expected)
})
