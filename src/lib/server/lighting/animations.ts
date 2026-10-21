import { LED_COUNT, type Frame } from "./openrgb"

export type Easing = "linear" | "smooth" | "ease-in" | "ease-out"
export interface AnimationStep {
	colors: Frame
	fade_ms: number
	hold_ms: number
	easing: Easing
}
export interface Animation {
	name: string
	description: string
	steps: AnimationStep[]
	repeat: number
}

export function hexColor(value: unknown): string {
	if (typeof value !== "string" || !/^#?[0-9a-fA-F]{6}$/.test(value))
		throw new Error("Colors must be six-digit RGB hex values")
	return value.replace(/^#/, "").toLowerCase()
}

/** One color fills the case; two address the top/bottom fans; 24 address each LED. */
export function expandColors(value: unknown): Frame {
	if (!Array.isArray(value) || ![1, 2, LED_COUNT].includes(value.length))
		throw new Error("colors must contain 1, 2, or 24 RGB hex values")
	const colors = value.map(hexColor)
	if (colors.length === 1) return Array<string>(LED_COUNT).fill(colors[0])
	if (colors.length === 2) return [...Array<string>(12).fill(colors[0]), ...Array<string>(12).fill(colors[1])]
	return colors
}

export function duration(value: unknown, fallback = 0): number {
	if (value === undefined) return fallback
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
		throw new Error("Durations must be finite nonnegative milliseconds")
	return value
}

export function easing(value: unknown): Easing {
	if (value === undefined) return "smooth"
	if (value !== "linear" && value !== "smooth" && value !== "ease-in" && value !== "ease-out")
		throw new Error("Unknown LED easing")
	return value
}

export function parseAnimation(value: unknown): Animation {
	if (!value || typeof value !== "object") throw new Error("Animation must be an object")
	const input = value as Record<string, unknown>
	if (typeof input.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(input.name))
		throw new Error("Animation name must use lowercase letters, digits and hyphens (1–64 characters)")
	if (typeof input.description !== "string" || !input.description.trim())
		throw new Error("Animation description is required")
	if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 4096)
		throw new Error("Animation requires 1–4096 steps")
	const repeat = input.repeat ?? 1
	if (typeof repeat !== "number" || !Number.isSafeInteger(repeat) || repeat < 0)
		throw new Error("repeat must be a nonnegative integer; 0 loops until stopped")
	const steps = input.steps.map((raw: unknown): AnimationStep => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw))
			throw new Error("Each animation step must be an object")
		const step = raw as Record<string, unknown>
		return {
			colors: expandColors(step.colors),
			fade_ms: duration(step.fade_ms),
			hold_ms: duration(step.hold_ms),
			easing: easing(step.easing),
		}
	})
	if (steps.every((step) => step.fade_ms + step.hold_ms === 0) && repeat !== 1)
		throw new Error("Repeated animations need a positive cycle duration")
	return { name: input.name, description: input.description.trim(), steps, repeat }
}

export function interpolate(from: Frame, to: Frame, fraction: number, curve: Easing): Frame {
	let t = Math.max(0, Math.min(1, fraction))
	if (curve === "smooth") t = t * t * (3 - 2 * t)
	else if (curve === "ease-in") t *= t
	else if (curve === "ease-out") t = 1 - (1 - t) ** 2
	return to.map((target, index) => {
		const start = from[index]
		return [0, 2, 4]
			.map((offset) =>
				Math.round(
					parseInt(start.slice(offset, offset + 2), 16) * (1 - t) +
						parseInt(target.slice(offset, offset + 2), 16) * t,
				)
					.toString(16)
					.padStart(2, "0"),
			)
			.join("")
	})
}

/** Absolute elapsed time keeps the requested cadence independent of timer/write delays. */
export function animationFrame(animation: Animation, initial: Frame, elapsedMs: number) {
	const cycleMs = animation.steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0)
	const last = animation.steps[animation.steps.length - 1].colors
	if (cycleMs === 0 || (animation.repeat > 0 && elapsedMs >= cycleMs * animation.repeat))
		return { colors: last, cycle: animation.repeat || 1, done: true }
	const cycle = Math.floor(elapsedMs / cycleMs)
	let remaining = elapsedMs - cycle * cycleMs
	let previous = cycle === 0 ? initial : last
	for (const step of animation.steps) {
		if (remaining < step.fade_ms)
			return {
				colors: interpolate(previous, step.colors, remaining / step.fade_ms, step.easing),
				cycle: cycle + 1,
				done: false,
			}
		remaining -= step.fade_ms
		if (remaining < step.hold_ms) return { colors: step.colors, cycle: cycle + 1, done: false }
		remaining -= step.hold_ms
		previous = step.colors
	}
	return { colors: last, cycle: cycle + 1, done: false }
}

function preset(name: string, description: string, steps: unknown[], repeat = 0): Animation {
	return parseAnimation({ name, description, steps, repeat })
}

const wheel = ["ff0000", "ff8000", "ffff00", "00ff00", "00ffff", "0080ff", "0000ff", "8000ff"]
export const BUILTIN_ANIMATIONS: Animation[] = [
	preset("breathe", "Slow warm amber breathing, fading between dim and bright.", [
		{ colors: ["b06020"], fade_ms: 2400, hold_ms: 200 },
		{ colors: ["080301"], fade_ms: 2400, hold_ms: 200 },
	]),
	preset("aurora", "Soft teal, blue and violet drift with different colors on each fan.", [
		{ colors: ["20a090", "6040b0"], fade_ms: 4000 },
		{ colors: ["305090", "20a090"], fade_ms: 4000 },
		{ colors: ["7040a0", "305090"], fade_ms: 4000 },
	]),
	preset(
		"rainbow",
		"A moving rainbow across all 24 LEDs.",
		Array.from({ length: 24 }, (_, shift) => ({
			colors: Array.from({ length: 24 }, (_, i) => wheel[Math.floor(((i + shift) % 24) / 3)]),
			fade_ms: 180,
			easing: "linear",
		})),
	),
	preset("heartbeat", "Two rose-colored pulses followed by a quiet pause.", [
		{ colors: ["c02050"], fade_ms: 150 },
		{ colors: ["100207"], fade_ms: 200 },
		{ colors: ["802040"], fade_ms: 180 },
		{ colors: ["100207"], fade_ms: 500, hold_ms: 1200 },
	]),
	preset(
		"sunrise",
		"One slow transition from deep red through amber to warm white.",
		[
			{ colors: ["100000"], fade_ms: 1000 },
			{ colors: ["802000"], fade_ms: 4000 },
			{ colors: ["d08030"], fade_ms: 5000 },
			{ colors: ["ffc080"], fade_ms: 5000 },
		],
		1,
	),
]
