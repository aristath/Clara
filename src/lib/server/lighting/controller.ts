import { setTimeout as sleep } from "node:timers/promises"
import { errorMessage } from "@clara/shared"
import { OpenRgb, LED_COUNT, type LightingDevice, type Frame } from "./openrgb"
import { animationFrame, duration, easing, expandColors, hexColor, parseAnimation, type Animation } from "./animations"
import type { LightingControls } from "./parameterized"

interface Playback {
	name: string
	controller: AbortController
	done: Promise<void>
	cycle: number
	repeat: number
	startedAt: number
	controls?: LightingControls
}

/** One process owns the physical LEDs, shared by chat, autonomy and playbooks. */
export class LightingController {
	private active: Playback | null = null
	private queue: Promise<unknown> = Promise.resolve()
	private closing = false
	private lastError: string | null = null
	constructor(private readonly connect: () => Promise<LightingDevice> = () => OpenRgb.connect()) {}

	private serial<T>(work: () => Promise<T>): Promise<T> {
		const result = this.queue.then(work)
		this.queue = result.catch(() => undefined)
		return result
	}

	playback() {
		return {
			playing: this.active !== null,
			animation: this.active
				? {
						name: this.active.name,
						started_at: this.active.startedAt,
						cycle: this.active.cycle,
						repeat: this.active.repeat,
						...this.active.controls,
					}
				: null,
			last_error: this.lastError,
		}
	}

	async status() {
		let device: LightingDevice | undefined
		try {
			device = await this.connect()
			const colors = await device.read()
			return {
				connected: true,
				led_count: colors.length,
				top: colors.slice(0, 12),
				bottom: colors.slice(12),
				verification: "SDK state",
				...this.playback(),
			}
		} catch (error) {
			return { connected: false, error: errorMessage(error), ...this.playback() }
		} finally {
			device?.close()
		}
	}

	async set(
		input: { color?: unknown; colors?: unknown; target?: unknown; transition_ms?: unknown; easing?: unknown },
		signal?: AbortSignal,
	) {
		const target = input.target ?? "all"
		if (target !== "all" && target !== "top" && target !== "bottom")
			throw new Error("target must be all, top or bottom")
		if ((input.color === undefined) === (input.colors === undefined))
			throw new Error("Supply exactly one of color or colors")
		if (input.colors !== undefined && target !== "all")
			throw new Error("Use color for a single fan; colors addresses all 24 LEDs")
		const colors = input.colors === undefined ? expandColors([hexColor(input.color)]) : expandColors(input.colors)
		const animation = parseAnimation({
			name: "transition",
			description: "Direct LED color transition",
			repeat: 1,
			steps: [{ colors, fade_ms: duration(input.transition_ms), easing: easing(input.easing) }],
		})
		return this.start(animation, signal, target)
	}

	play(value: unknown, signal?: AbortSignal, options?: { target?: unknown; controls?: LightingControls }) {
		const target = options?.target ?? "all"
		if (target !== "all" && target !== "top" && target !== "bottom")
			throw new Error("target must be all, top or bottom")
		return this.start(parseAnimation(value), signal, target, options?.controls)
	}

	private start(
		animation: Animation,
		signal?: AbortSignal,
		target = "all",
		controls?: LightingControls,
	): Promise<ReturnType<LightingController["playback"]>> {
		return this.serial(async () => {
			if (this.closing) throw new Error("LED controller is shutting down")
			signal?.throwIfAborted()
			await this.cancel()
			signal?.throwIfAborted()
			let ready!: () => void
			let failed!: (error: unknown) => void
			const started = new Promise<void>((resolve, reject) => {
				ready = resolve
				failed = reject
			})
			const run: Playback = {
				name: animation.name,
				controller: new AbortController(),
				done: Promise.resolve(),
				cycle: 0,
				repeat: animation.repeat,
				startedAt: Date.now(),
				controls,
			}
			this.active = run
			this.lastError = null
			// Cancellation of the initiating call applies only until playback is accepted.
			const abort = () => run.controller.abort()
			signal?.addEventListener("abort", abort, { once: true })
			run.done = this.render(run, animation, ready, failed, target)
			try {
				await started
			} finally {
				signal?.removeEventListener("abort", abort)
			}
			return this.playback()
		})
	}

	private async render(
		run: Playback,
		animation: Animation,
		ready: () => void,
		failed: (error: unknown) => void,
		target: string,
	): Promise<void> {
		let device: LightingDevice | undefined
		let accepted = false
		const signal = run.controller.signal
		const close = () => device?.close()
		signal.addEventListener("abort", close, { once: true })
		try {
			device = await this.connect()
			signal.throwIfAborted()
			await device.prepare()
			let frame = await device.read()
			if (frame.length !== LED_COUNT) throw new Error("Expected 24 configured case LEDs")
			if (target !== "all") {
				const start = target === "top" ? 0 : 12
				for (const step of animation.steps)
					step.colors = frame.map((color, index) =>
						index >= start && index < start + 12 ? step.colors[index] : color,
					)
			}
			const emit = async (colors: Frame) => {
				signal.throwIfAborted()
				if (accepted && frame.every((color, index) => color === colors[index])) return
				await device!.write(colors)
				frame = colors
				if (!accepted) {
					await this.verify(device!, colors)
					signal.throwIfAborted()
					accepted = true
					ready()
				}
			}
			const initial = frame
			const started = performance.now()
			const cycleMs = animation.steps.reduce((sum, step) => sum + step.fade_ms + step.hold_ms, 0)
			while (true) {
				const sampled = animationFrame(animation, initial, performance.now() - started)
				run.cycle = sampled.cycle
				await emit(sampled.colors)
				if (sampled.done) break
				const elapsed = performance.now() - started
				const next = Math.min(
					Math.floor(elapsed / 50 + 1) * 50,
					animation.repeat > 0 ? cycleMs * animation.repeat : Infinity,
				)
				await sleep(Math.max(0, next - elapsed), undefined, { signal })
			}
			await this.verify(device, frame)
		} catch (error) {
			if (!signal.aborted) this.lastError = errorMessage(error)
			if (!accepted) failed(error)
		} finally {
			signal.removeEventListener("abort", close)
			device?.close()
			if (this.active === run) this.active = null
		}
	}

	private async verify(device: LightingDevice, expected: Frame): Promise<void> {
		const actual = await device.read()
		if (actual.length !== expected.length || actual.some((color, index) => color !== expected[index]))
			throw new Error("OpenRGB LED readback does not match the requested colors")
	}

	private async cancel(): Promise<void> {
		const run = this.active
		if (!run) return
		run.controller.abort()
		await run.done
	}

	stop() {
		return this.serial(async () => {
			await this.cancel()
			return this.playback()
		})
	}

	async shutdown(): Promise<void> {
		this.closing = true
		this.active?.controller.abort()
		await this.serial(() => this.cancel())
	}
}

export const lightingController = new LightingController()
