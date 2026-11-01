import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { expect, it } from "vitest"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { validateRecipe, targetInvocation } from "./recipes"

const recipe = validateRecipe("video", JSON.parse(readFileSync(resolve("data/shortcodes/video.json"), "utf8")))
async function invocation(text: string) {
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "video-test" }],
		() => undefined,
		(call) => calls.push(call),
	)
	for (const character of text) await parser.push(character)
	await parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0].error).toBeUndefined()
	return targetInvocation(calls[0].recipe, calls[0].props, calls[0].content)
}
it("leaves every omitted video setting to the editable playbook recipe", async () => {
	expect(await invocation("<video>Clara waves</video>")).toEqual({
		name: "run_playbook",
		args: { playbook_id: "generate-clara-video", inputs: { prompt: "Clara waves" } },
	})
	expect(recipe.props).not.toHaveProperty("count")
	expect(recipe.props).not.toHaveProperty("style")
})
it("forwards endpoints, explicit false values and nested image options", async () => {
	expect(
		await invocation(
			`<video start_frame="start" end_frame="end" frames=17 fps=12 tiled_vae=false guidance_high=2 switch_step=3 start_frame_options='{"style":"retroanime"}' entities='[]'>A boat</video>`,
		),
	).toEqual({
		name: "run_playbook",
		args: {
			playbook_id: "generate-clara-video",
			inputs: {
				prompt: "A boat",
				start_frame: "start",
				end_frame: "end",
				frames: 17,
				fps: 12,
				tiled_vae: false,
				guidance_high: 2,
				switch_step: 3,
				start_frame_options: { style: "retroanime" },
				entities: [],
			},
		},
	})
})
