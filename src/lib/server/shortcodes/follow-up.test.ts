import { expect, it } from "vitest"
import { readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import type { ToolPermissionProfileId } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createRunToolExposure } from "../chat/tool-exposure"
import { validateRecipe } from "./recipes"
import { ShortcodeStore } from "./store"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { actionNeedsResult } from "./continuation"
import { CLARA_DIR } from "../core/paths"
import { installFollowUpRecipe } from "./follow-up"
const recipe = validateRecipe("follow-up", JSON.parse(readFileSync("data/shortcodes/follow-up.json", "utf8")))

it("executes only actual response markup and never requires an immediate result continuation", async () => {
	const calls: ShortcodeInvocation[] = [],
		visible: string[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "test" }],
		(text) => visible.push(text),
		(call) => calls.push(call),
	)
	await parser.push(
		'`<follow-up/>`\n\n```html\n<follow-up/>\n```\n\n> <follow-up/>\n\nA pause. <follow-up seconds="0.25"/>',
	)
	await parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0]).toMatchObject({ props: { seconds: 0.25 }, content: "" })
	expect(visible.join("")).toContain("A pause.")
	expect(actionNeedsResult(recipe.tool_call, recipe.continue_on_result)).toBe(false)
})
it.each(["normal", "inner", "autonomy", "reminder", "worker"])(
	"has correct availability, discovery and native correction in %s",
	(kind) => {
		fixtureSession(chatStore(), kind)
		if (kind !== "normal")
			chatStore().update(kind, (chat) => {
				chat.metadata.meta.system =
					kind === "inner"
						? { kind: "inner_thought", ownerUserId: "clara" }
						: kind === "worker"
							? { kind: "worker", jobId: "branch", ownerUserId: "user-1", profile: "chat" }
							: {
									kind: "autonomy",
									autonomyKind: kind === "reminder" ? "user" : "generic",
									ownerUserId: "user-1",
								}
			})
		const profile: ToolPermissionProfileId =
			kind === "inner" ? "inner_thought" : kind === "autonomy" ? "inner_autonomy" : "chat"
		const exposure = createRunToolExposure({
			toolContext: { sessionId: kind },
			permissionScope: { profile, sessionId: kind, settings: {} },
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		const definitions = exposure.availableDefinitions!()
		expect(definitions.some((d) => d.type === "function" && d.function.name === "chat_follow_up")).toBe(
			kind === "normal",
		)
		if (kind === "normal") {
			exposure.setInlineActions!([{ recipe, revision: "test" }])
			expect(exposure.inlineActionCorrection!('follow-up seconds="2"/')).toMatchObject({
				ok: false,
				data: { executed: false },
				text: expect.stringContaining('<follow-up seconds="2"/>') as unknown,
			})
		} else exposure.setInlineActions!([])
		expect(
			exposure
				.visibleTools()
				.some((d) => d.type === "function" && ["follow-up", "chat_follow_up"].includes(d.function.name)),
		).toBe(false)
		expect(exposure.inlineActionCorrection!("follow-up") !== undefined).toBe(kind === "normal")
	},
)
it("installs the recipe once without replacing edits or resurrecting deliberate deletion", () => {
	installFollowUpRecipe()
	const path = join(CLARA_DIR, "shortcodes/follow-up.json")
	expect(new ShortcodeStore().readRecipe("follow-up").recipe).toEqual(recipe)
	const edited = { ...recipe, enabled: false }
	writeFileSync(path, JSON.stringify(edited))
	installFollowUpRecipe()
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(edited)
	rmSync(path)
	installFollowUpRecipe()
	expect(existsSync(path)).toBe(false)
})
