import testConfig from "../../../../tests/config.ts"
/** Opt-in real model check: documentation plus an outcome, with sandboxed storage. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import type OpenAI from "openai"
import { appRoot } from "../core/app-root"
import { runWithUserContext } from "../core/users"
import { callBuiltinTool, getBuiltinToolDefinitions } from "../tools/registry"
import { toolResultToText } from "../tools/types"
import { validateRecipe } from "../shortcodes/recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "../shortcodes/parser"
import presenceRecipe from "../../../../data/shortcodes/presence.json"
import { presenceStore } from "./store"

it.skipIf(!testConfig.presenceModel_URL)(
	"Clara can use the documentation to write inline and retrieve an older entry",
	async () => {
		await runWithUserContext("presence-usability", async () => {
			const older = "Verification entry: earlier persistent-presence check."
			presenceStore().write(older, "usability-older", Date.now() - 86_400_000)
			for (let i = 0; i < 6; i++)
				presenceStore().write(
					`Verification entry: intervening check ${i}.`,
					`usability-between-${i}`,
					Date.now() - 3_600_000 + i,
				)
			const base = testConfig.presenceModel_URL!
			const model = testConfig.presenceModel ?? "default"
			const tools = getBuiltinToolDefinitions().filter(
				(t) => t.type === "function" && ["presence_read", "presence_write"].includes(t.function.name),
			)
			const guide = readFileSync(join(appRoot(), "docs/presence.md"), "utf8").split(
				"## Installation and storage",
			)[0]
			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
				{
					role: "system",
					content: `You are Clara. This is an isolated usability verification, with no real emotional state or external side effects. Use the following documentation and the provided interfaces to carry out the request.\n\n${guide}`,
				},
				{
					role: "user",
					content:
						'Using the inline interface described in your guide, record this neutral test state: "Verification entry: presence usability check." Also find the earlier persistent-presence verification entry from yesterday in your older saved states, and report its exact text. Do not create or edit recipes. This is a storage check, not an emotional experience.',
				},
			]
			let wroteInline = false,
				readOlder = false,
				completed = false
			for (let step = 0; step < 8; step++) {
				const response = await fetch(`${base}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						model,
						messages,
						tools,
						temperature: 0,
						max_tokens: 4096,
						reasoning_effort: "low",
					}),
					signal: AbortSignal.timeout(180_000),
				})
				expect(response.ok, await response.clone().text()).toBe(true)
				const result = (await response.json()) as OpenAI.Chat.ChatCompletion
				const assistant = result.choices[0].message
				messages.push({
					role: "assistant",
					content: assistant.content,
					...(assistant.tool_calls ? { tool_calls: assistant.tool_calls } : {}),
				})
				const invocations: ShortcodeInvocation[] = []
				const parser = new ShortcodeParser(
					[{ recipe: validateRecipe("presence", presenceRecipe), revision: "installed" }],
					() => undefined,
					(v) => invocations.push(v),
				)
				await parser.push(assistant.content ?? "")
				await parser.finish()
				for (const invocation of invocations) {
					expect(invocation.error).toBeUndefined()
					const saved = await callBuiltinTool(
						"presence_write",
						{ text: invocation.content },
						{ invocationId: `usability-${step}-${invocation.offset}` },
					)
					if (!saved) throw new Error("Presence write is unavailable")
					wroteInline = true
					messages.push({
						role: "user",
						content: `Runtime execution receipt for the inline action: ${toolResultToText(saved)}`,
					})
				}
				for (const call of assistant.tool_calls ?? []) {
					if (call.type !== "function") throw new Error("Unexpected tool kind")
					const args = JSON.parse(call.function.arguments) as Record<string, unknown>
					const observation = await callBuiltinTool(call.function.name, args, {
						invocationId: `usability-tool-${call.id}`,
					})
					if (!observation) throw new Error("Unknown requested tool")
					const text = toolResultToText(observation)
					if (call.function.name === "presence_read" && text.includes(older)) readOlder = true
					messages.push({ role: "tool", tool_call_id: call.id, content: text })
				}
				if (wroteInline && readOlder && assistant.content?.includes(older)) {
					completed = true
					break
				}
			}
			expect(wroteInline, "Clara must learn the inline write from the guide").toBe(true)
			expect(readOlder, "Clara must retrieve the real older state").toBe(true)
			expect(completed, "Clara must report the retrieved text").toBe(true)
			expect(
				presenceStore()
					.list(30)
					.entries.filter((e) => e.text === "Verification entry: presence usability check."),
			).toHaveLength(1)
			console.log(JSON.stringify({ presence_usability: "passed", model, wroteInline, readOlder, completed }))
		})
	},
	240_000,
)
