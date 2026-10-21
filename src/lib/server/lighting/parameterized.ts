import { BUILTIN_ANIMATIONS, expandColors, hexColor, interpolate, parseAnimation, type Animation } from "./animations"

export const LIGHTING_TYPES = ["heartbeat", "breathe", "aurora", "rainbow", "sunrise"] as const
export type LightingType = (typeof LIGHTING_TYPES)[number]
export interface LightingControls {
	type: LightingType
	colors: string[]
	/** Complete heartbeats / breaths / animation cycles per minute. */
	rate: number
}

function paletteColor(colors: string[], position: number): string {
	const index = Math.floor(position) % colors.length
	return interpolate(
		expandColors([colors[index]]),
		expandColors([colors[(index + 1) % colors.length]]),
		position % 1,
		"linear",
	)[0]
}

/** Compile animation controls into the existing renderer's frame program. */
export function controlledAnimation(value: unknown): { animation: Animation; controls: LightingControls } {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("animation must be an object")
	const input = value as Record<string, unknown>
	if (Object.keys(input).some((key) => !["type", "colors", "rate", "repeat"].includes(key)))
		throw new Error("Unknown animation option")
	if (!LIGHTING_TYPES.includes(input.type as LightingType))
		throw new Error(`animation.type must be ${LIGHTING_TYPES.join(", ")}`)
	const type = input.type as LightingType
	const original = BUILTIN_ANIMATIONS.find((animation) => animation.name === type)!
	const animation = structuredClone(original)
	const originalMs = original.steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0)
	const rate = input.rate ?? 60_000 / originalMs
	if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || !Number.isFinite(60_000 / rate))
		throw new Error("animation.rate must be a positive finite rate per minute; heartbeat uses beats per minute")
	let colors: string[]
	if (input.colors === undefined) {
		colors =
			type === "heartbeat" || type === "breathe"
				? [original.steps[1].colors[0], original.steps[0].colors[0]]
				: [...new Set(original.steps.flatMap((step) => step.colors))]
	} else {
		if (!Array.isArray(input.colors) || !input.colors.length || input.colors.length > 24)
			throw new Error("animation.colors must contain 1–24 RGB hex colors")
		colors = input.colors.map(hexColor)
		if (type === "heartbeat" || type === "breathe") {
			if (colors.length === 1) colors = ["000000", colors[0]]
			if (colors.length !== 2)
				throw new Error(`${type} colors must be [background, pulse], or a single pulse color`)
			const [background, pulse] = colors
			animation.steps[0].colors = expandColors([pulse])
			animation.steps[1].colors = expandColors([background])
			if (type === "heartbeat") {
				animation.steps[2].colors = interpolate(
					expandColors([background]),
					expandColors([pulse]),
					0.65,
					"linear",
				)
				animation.steps[3].colors = expandColors([background])
			}
		} else if (type === "aurora") {
			animation.steps = colors.map((color, i) => ({
				colors: expandColors([color, colors[(i + 1) % colors.length]]),
				fade_ms: originalMs / colors.length,
				hold_ms: 0,
				easing: "smooth",
			}))
		} else if (type === "rainbow") {
			animation.steps = Array.from({ length: 24 }, (_, phase) => ({
				colors: Array.from({ length: 24 }, (_, led) =>
					paletteColor(colors, (((led + phase) % 24) * colors.length) / 24),
				),
				fade_ms: originalMs / 24,
				hold_ms: 0,
				easing: "linear",
			}))
		} else {
			animation.steps = colors.map((color) => ({
				colors: expandColors([color]),
				fade_ms: originalMs / colors.length,
				hold_ms: 0,
				easing: "smooth",
			}))
		}
	}
	const scale = 60_000 / rate / originalMs
	for (const step of animation.steps) {
		step.fade_ms *= scale
		step.hold_ms *= scale
	}
	if (input.repeat !== undefined) animation.repeat = input.repeat as number
	return { animation: parseAnimation(animation), controls: { type, colors, rate } }
}
