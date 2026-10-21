import { setTimeout as sleep } from "node:timers/promises"
import { errorMessage } from "@clara/shared"
import { OpenRgb, LED_COUNT, type LightingDevice, type Frame } from "./openrgb"
import { duration, easing, expandColors, hexColor, interpolate, parseAnimation, type Animation } from "./animations"

interface Playback {
	name: string
	controller: AbortController
	done: Promise<void>
	cycle: number
	repeat: number
	startedAt: number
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

	play(value: unknown, signal?: AbortSignal) {
		return this.start(parseAnimation(value), signal)
	}

	private start(
		animation: Animation,
		signal?: AbortSignal,
		target = "all",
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
				const wanted = animation.steps[0].colors
				animation.steps[0].colors = frame.map((color, index) =>
					index >= start && index < start + 12 ? wanted[index] : color,
				)
			}
			let lastWrite = -Infinity
			const emit = async (colors: Frame) => {
				signal.throwIfAborted()
				if (accepted && frame.every((color, index) => color === colors[index])) return
				const wait = lastWrite + 50 - Date.now()
				if (wait > 0) await sleep(wait, undefined, { signal })
				await device!.write(colors)
				lastWrite = Date.now()
				frame = colors
				if (!accepted) {
					await this.verify(device!, colors)
					signal.throwIfAborted()
					accepted = true
					ready()
				}
			}
			while (animation.repeat === 0 || run.cycle < animation.repeat) {
				run.cycle++
				const cycleStart = Date.now()
				for (const step of animation.steps) {
					const from = frame
					if (step.fade_ms > 0) {
						const started = Date.now()
						await emit(from)
						while (Date.now() - started < step.fade_ms) {
							await sleep(Math.min(50, step.fade_ms - (Date.now() - started)), undefined, { signal })
							await emit(
								interpolate(from, step.colors, (Date.now() - started) / step.fade_ms, step.easing),
							)
						}
					}
					await emit(step.colors)
					if (step.hold_ms > 0) await sleep(step.hold_ms, undefined, { signal })
				}
				// Tiny authored durations cannot spin the event loop or saturate the SDK.
				if (animation.repeat === 0 || run.cycle < animation.repeat)
					await sleep(Math.max(0, 50 - (Date.now() - cycleStart)), undefined, { signal })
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
