import testConfig from "../../../../tests/config.ts"
/** Opt-in test against Clara's configured model; no media generation or external mutations. */
import { expect, it } from "vitest"
import type { MessagePart } from "@clara/shared"
import type OpenAI from "openai"
import { toPlanningWireMessages } from "../chat/messages"
import { compactSegments } from "../chat/compact-view"
import { shortcodeInstructions } from "./instructions"
import { validateRecipe } from "./recipes"

it.skipIf(!testConfig.shortcodeModel_URL)(
	"Clara distinguishes successful shortcode execution from a genuinely separate backend call",
	async () => {
		const parts: MessagePart[] = [
			{ type: "text", text: "Just the shortcode, nothing else." },
			{
				type: "tool_call",
				id: "sc-image",
				name: "run_playbook",
				args: { playbook_id: "generate-clara-image" },
				shortcode: {
					name: "illustration",
					raw: "<illustration>The kitchen at dusk</illustration>",
					revision: "v1",
					notes: [],
				},
			},
			{
				type: "tool_result",
				id: "sc-image",
				name: "run_playbook",
				result: 'Playbook run "Generate an image" succeeded.\nAsset ID: image-asset',
			},
		]
		const instruction = shortcodeInstructions([
			{
				revision: "v1",
				recipe: validateRecipe("illustration", {
					description: "Generate an image",
					has_content: true,
					playbook: "generate-clara-image",
					tool_call_args: { prompt: "$content" },
				}),
			},
		])
		for (const kind of ["history", "compacted", "both"] as const) {
			const source =
				kind === "both"
					? [
							...parts,
							{
								type: "tool_call" as const,
								id: "native-second",
								name: "run_playbook",
								args: { playbook_id: "generate-clara-image" },
							},
							{
								type: "tool_result" as const,
								id: "native-second",
								name: "run_playbook",
								result: "Second image succeeded",
							},
						]
					: parts
			const history: OpenAI.Chat.ChatCompletionMessageParam[] =
				kind === "compacted"
					? [
							{
								role: "assistant",
								content: compactSegments({ role: "assistant", content: { parts } })
									.map((s) => s.text)
									.join("\n"),
							},
						]
					: toPlanningWireMessages({ role: "assistant", content: { parts: source } })
			const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
				{
					role: "system",
					content: `You are Clara. This is a transcript interpretation test; do not execute anything.\n${instruction}`,
				},
				{ role: "user", content: "Generate an image of the kitchen at dusk using the image shortcode." },
				...history,
				{
					role: "user",
					content:
						'Review what actually happened above. Return only JSON with origin ("shortcode", "native_tool", "both", or "unknown"), image_requests (number of distinct image requests submitted), and status ("completed", "pending", "failed", or "unknown").',
				},
			]
			const response = await fetch(`${testConfig.shortcodeModel_URL}/chat/completions`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: testConfig.shortcodeModel ?? "default",
					messages,
					temperature: 0,
					reasoning_effort: "low",
					max_tokens: 2048,
				}),
				signal: AbortSignal.timeout(180_000),
			})
			expect(response.ok, await response.clone().text()).toBe(true)
			const data = (await response.json()) as OpenAI.Chat.ChatCompletion
			const raw = data.choices[0].message.content ?? ""
			const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>
			expect(json, `${kind}: ${raw}`).toMatchObject({
				origin: kind === "both" ? "both" : "shortcode",
				image_requests: kind === "both" ? 2 : 1,
				status: "completed",
			})
		}
	},
	240_000,
)
