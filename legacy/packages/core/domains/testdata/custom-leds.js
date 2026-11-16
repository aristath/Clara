/* global playbook, toolResult, finish */
const fs = require("node:fs")
const path = require("node:path")
const recipe = JSON.parse(fs.readFileSync(path.join(playbook.dir, "recipe.json"), "utf8"))
const profile = recipe.heart_rate
const raw = process.env.lighting
let control =
	raw === undefined || raw.trim() === ""
		? { animation: { ...recipe.default_animation, rate: profile.resting_bpm } }
		: JSON.parse(raw)
if (!control || typeof control !== "object" || Array.isArray(control))
	throw new Error("inputs.lighting must be a control_lighting argument object")
if (control.animation !== undefined) {
	if (!control.animation || typeof control.animation !== "object" || Array.isArray(control.animation))
		throw new Error("lighting.animation must be an object")
	if (control.animation.type === "heartbeat") {
		control.animation.rate ??= profile.resting_bpm
		control.animation.colors ??= recipe.default_animation.colors
	}
}
const applied = await toolResult("control_lighting", control)
if (!applied.ok) throw new Error(applied.text)
const status =
	!Object.keys(control).length || control.action === "status" ? applied : await toolResult("control_lighting", {})
if (!status.ok) throw new Error(status.text)
const animation = status.data.animation
const summary =
	status.data.playing && animation
		? `LEDs: ${animation.type || animation.name}${animation.rate ? ` at ${animation.rate} per minute` : ""}.`
		: "LEDs: current colors and playback state verified."
await finish({
	ok: true,
	text: summary,
	data: { control, heart_rate: profile, lighting: status.data },
})
