import { scryptSync } from "node:crypto"
import { expect } from "vitest"
import { parseMarkdownChat, serializeMarkdownChat, type MarkdownChat } from "./markdown"

interface Step {
	label: string
	files: Record<string, { text?: string; mode: number; directory?: boolean }>
	result?: unknown
	error?: unknown
	notifications: unknown[]
	effects: unknown[]
}
interface Scenario {
	name: string
	steps: Step[]
}

function edit(step: Step, operation: (chat: MarkdownChat) => void, path = "chats/chat.md") {
	const file = step.files[path],
		chat = parseMarkdownChat(file.text!)
	expect(serializeMarkdownChat(chat)).toBe(file.text)
	operation(chat)
	file.text = serializeMarkdownChat(chat)
}

/** Apply only named, asserted corrections to a copy of the immutable TS oracle. */
export function compareMutationPredecessor(actual: unknown[], captured: unknown[]): void {
	expect(actual).toHaveLength(captured.length)
	for (let index = 0; index < captured.length; index++) {
		const before = structuredClone(captured[index]) as Scenario,
			after = structuredClone(actual[index]) as Scenario
		expect(after.name).toBe(before.name)
		expect(after.steps.map(({ label }) => label)).toEqual(before.steps.map(({ label }) => label))
		if (before.name.startsWith("delete-")) {
			// Intentional change: cancellation settles before the complete document
			// is removed. These cases no longer retain the predecessor's tombstone.
			expect(after.steps[0].result).toBe(true)
			expect(after.steps[1].result).toBe(false)
			for (const step of after.steps) {
				expect(step.error).toBeUndefined()
				expect(step.files).not.toHaveProperty("chats/chat.md")
			}
			if (!before.name.endsWith("succeeded"))
				expect(after.steps[0].effects).toContainEqual({ cancel: "11111111-1111-4111-8111-111111111111" })
			continue
		}
		if (before.name === "privacy") {
			const oracle = parseMarkdownChat(before.steps[0].files["chats/chat.md"].text!).metadata.meta.privacy as {
				password: { salt: string; hash: string }
			}
			let credential: string | undefined
			for (const step of after.steps) {
				for (const [path, file] of Object.entries(step.files)) {
					if (!path.endsWith(".md") || !file.text?.startsWith("<!-- clara:chat -->")) continue
					edit(
						step,
						(chat) => {
							const verifier = (chat.metadata.meta.privacy as typeof oracle).password
							expect(Buffer.from(verifier.salt, "base64url")).toHaveLength(16)
							expect(verifier.hash).toBe(
								scryptSync("synthetic fixture password", verifier.salt, 64, {
									N: 16384,
									r: 8,
									p: 1,
								}).toString("base64url"),
							)
							const value = JSON.stringify(verifier)
							expect(credential ?? value).toBe(value)
							credential = value
							// Native entropy is not controlled by the old Node randomBytes mock.
							verifier.salt = oracle.password.salt
							verifier.hash = oracle.password.hash
						},
						path,
					)
				}
				if (step.result && typeof step.result === "object" && "meta" in step.result) {
					const result = step.result as { meta: string }
					const meta = JSON.parse(result.meta) as { privacy?: typeof oracle }
					if (meta.privacy) {
						meta.privacy.password.salt = oracle.password.salt
						meta.privacy.password.hash = oracle.password.hash
						result.meta = JSON.stringify(meta)
					}
				}
			}
		}
		const receipts = new Map<string, string>(),
			identities = new Map<string, string>()
		for (const step of after.steps) {
			for (const [path, file] of Object.entries(step.files)) {
				if (!path.endsWith(".md") || !file.text?.startsWith("<!-- clara:chat -->")) continue
				file.text = file.text.replace(
					/(<!-- clara:message -->\n)([^\n]*)/g,
					(_match, prefix: string, line: string) => {
						const metadata = JSON.parse(line) as Record<string, unknown>,
							receipt = metadata.request_id
						if (typeof receipt !== "string" || !receipt.startsWith("mutation:")) return prefix + line
						expect(receipt).toMatch(
							/^mutation:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?::row:\d+)?$/,
						)
						const identity = JSON.stringify([path, metadata.id, metadata.role, metadata.created_at])
						expect(receipts.get(receipt) ?? identity).toBe(identity)
						expect(identities.get(identity) ?? receipt).toBe(receipt)
						receipts.set(receipt, identity)
						identities.set(identity, receipt)
						// Retain every other byte, including body text and JSON field order.
						return prefix + line.replace(`,"request_id":${JSON.stringify(receipt)}`, "")
					},
				)
			}
		}
		for (const step of before.steps) {
			if (before.name === "append")
				edit(step, (chat) => {
					chat.metadata.revision!--
				})
			if (before.name === "title-manual" && step.label !== "fallback")
				edit(step, (chat) => {
					chat.metadata.revision!--
				})
			if (/^(clear|delete)-(queued|running|pending|succeeded)$/.test(before.name)) {
				// Queue invalidation and history removal now share one publication.
				edit(step, (chat) => {
					chat.metadata.revision!--
					if (before.name.startsWith("clear-")) chat.metadata.meta.history_queue_cutoff = 3
				})
			}
			if (/^(replace|clear|delete)-succeeded$/.test(before.name)) {
				// The TS predecessor discarded completed action receipts and outcomes.
				// Preserve the exact seeded result, not just its terminal status.
				edit(step, (chat) => {
					expect(chat.actions).toBeUndefined()
					chat.actions = {
						"11111111-1111-4111-8111-111111111111": {
							meta: {
								id: "11111111-1111-4111-8111-111111111111",
								name: "fixture",
								callId: "accepted-call",
								owner: {
									userId: `mutation-fixture-${before.name}`,
									sessionId: "chat",
									messageId: 2,
									runId: "accepted-run",
									workspace: "/fixture/workspace",
								},
								cancelRequested: false,
								revision: 1,
								order: 1700000000123000,
								status: "succeeded",
								resultRevision: 1,
								createdAt: 1700000000123,
								updatedAt: 1700000000123,
								mode: "wait",
							},
							payloads: {
								"args.json": { revision: 0, value: { value: "Retain accepted work" } },
								"result.json": {
									revision: 1,
									value: { ok: true, text: "Accepted once", data: { retained: true } },
								},
							},
						},
					}
				})
			}
		}
		if (/^clear-(queued|running|pending)$/.test(before.name)) {
			// The synchronous capture did not drain its dynamic-import callback.
			// Public HTTP yields before the snapshot, so it observes cancellation.
			// Assert that exact physical request on both explicit clear calls.
			for (const step of before.steps) {
				expect(step.effects).toEqual([])
				step.effects = [{ cancel: "11111111-1111-4111-8111-111111111111" }]
			}
		}
		if (before.name === "failure-clear")
			edit(before.steps[1], (chat) => {
				chat.metadata.meta.history_queue_cutoff = 0
			})
		if (before.name === "title-manual") {
			expect(before.steps[1].notifications).toEqual([{ sessionChange: true }, { sessionChange: true }])
			// A delayed title no longer publishes unchanged manual metadata or
			// emits a second change event after the actual rename notification.
			before.steps[1].notifications = [{ sessionChange: true }]
		}
		if (before.name === "failure-append") {
			// The bridge fails before native ID allocation; TS allocated before its
			// failed write. No accepted or published message changes its identity.
			for (const step of before.steps) {
				const sequence = step.files["chats/.message-sequence"]
				sequence.text = `${Number(sequence.text) - 1}\n`
			}
			expect(before.steps[1].result).toEqual({ id: 4, created_at: 1700000001000 })
			before.steps[1].result = { id: 3, created_at: 1700000001000 }
			edit(before.steps[1], (chat) => {
				expect(chat.messages.at(-1)!.id).toBe(4)
				chat.messages.at(-1)!.id = 3
			})
		}
		if (before.name === "listening-failure") {
			// This captured fixture fails the second bridge write. One native command
			// now performs the complete transfer, so that bridge fault reaches the
			// next request. A separate native test fails the target publication after
			// releasing the other listener and proves forward retry without rollback.
			expect(before.steps[0].error).toEqual({
				name: "Error",
				message: "Conversation changed concurrently; read it again before editing",
			})
			delete before.steps[0].error
			before.steps[0].result = { ...(before.steps[1].result as object), updated_at: 1700000000000, revision: 4 }
			edit(
				before.steps[0],
				(chat) => {
					chat.metadata.meta.listening_mode = "disabled"
					chat.metadata.revision = 3
				},
				"chats/other.md",
			)
			delete before.steps[1].result
			before.steps[1].error = { name: "Error", message: "Fixture publication failed" }
			before.steps[1].notifications = []
			before.steps[1].files = structuredClone(before.steps[0].files)
		}
		// This separate channel coalesces invalidation hints once per JS turn.
		// HTTP yields between fixture setup and publication; compare the presence
		// of its hint per operation without coupling it to activity-channel order.
		// Every activity, finalization, physical effect and saved byte stays exact.
		const sessionHint = (value: unknown) => JSON.stringify(value) === '{"sessionChange":true}'
		for (let step = 0; step < before.steps.length; step++) {
			expect(after.steps[step].notifications.some(sessionHint)).toBe(
				before.steps[step].notifications.some(sessionHint),
			)
			for (const scenario of [before, after])
				scenario.steps[step].notifications = scenario.steps[step].notifications.filter(
					(value) => !sessionHint(value),
				)
			// Native activity and local finalization callbacks use separate transports.
			// Preserve every payload, count and within-channel order; their relative
			// callback timing is no longer one synchronous JavaScript call stack.
			for (const scenario of [before, after])
				scenario.steps[step].notifications.sort((left, right) =>
					Object.keys(left as object)[0].localeCompare(Object.keys(right as object)[0]),
				)
		}
		expect(after, before.name).toEqual(before)
	}
}
