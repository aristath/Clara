import type { PlaybackManifest, PlaybackScene } from "./manifest"

export interface PlaybackNavigation {
	next(): Promise<void>
	go(index: number): Promise<void>
}
/** A Monogatari scene action owns both tracks and one clock. No scene advances on wall time while buffering. */
export class ComicPlayback {
	private index = 0
	private scene?: PlaybackScene
	private tracks: HTMLMediaElement[] = []
	private imageReady = false
	private requested = false
	private hasStarted = false
	private complete = false
	private muted = false
	private elapsed = 0
	private lastTick = 0
	private frame = 0
	private starting = false
	private moving = false
	private generation = 0
	private events = new AbortController()
	private failure = ""
	private readonly stage = document.getElementById("stage")!
	private readonly caption = document.getElementById("caption")!
	private readonly status = document.getElementById("status")!
	private readonly error = document.getElementById("error")!
	private readonly counter = document.getElementById("scene-number")!
	private readonly progress = document.getElementById("progress") as HTMLProgressElement
	private readonly playButton = document.getElementById("play") as HTMLButtonElement
	private readonly previousButton = document.getElementById("previous") as HTMLButtonElement
	private readonly nextButton = document.getElementById("next") as HTMLButtonElement
	private readonly muteButton = document.getElementById("mute") as HTMLButtonElement
	private readonly retryButton = document.getElementById("retry") as HTMLButtonElement

	constructor(
		private manifest: PlaybackManifest,
		private assetUrl: (id: string) => string,
		private navigation: PlaybackNavigation,
	) {
		document.getElementById("title")!.textContent = manifest.title
		this.playButton.onclick = () => {
			if (this.complete) void this.navigate(0)
			else if (this.requested) this.pause()
			else this.play()
		}
		this.previousButton.onclick = () => {
			void this.navigate(this.index - 1)
		}
		this.nextButton.onclick = () => {
			void this.advance()
		}
		this.retryButton.onclick = () => {
			void this.navigate(this.index)
		}
		this.muteButton.onclick = () => {
			this.muted = !this.muted
			this.setSound()
			this.render()
		}
		document.getElementById("fullscreen")!.onclick = () => {
			if (document.fullscreenElement)
				void document.exitFullscreen().catch(() => {
					/* Fullscreen may be denied by the host. */
				})
			else
				void document
					.querySelector("main")!
					.requestFullscreen()
					.catch(() => {
						/* Playback remains available in the embedded frame. */
					})
		}
		document.addEventListener("visibilitychange", () => {
			if (document.hidden) this.pause()
		})
		window.addEventListener("pagehide", () => this.dispose())
		window.addEventListener("keydown", (event) => {
			if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return
			if (event.key === "ArrowRight") {
				event.preventDefault()
				void this.advance()
			} else if (event.key === "ArrowLeft") {
				event.preventDefault()
				void this.navigate(this.index - 1)
			} else if (event.key === " " && !(event.target instanceof HTMLButtonElement)) {
				event.preventDefault()
				if (this.requested) this.pause()
				else this.play()
			}
		})
	}
	enter(index: number): void {
		if (index === this.manifest.scenes.length) {
			this.index = index
			this.complete = true
			this.pause()
			cancelAnimationFrame(this.frame)
			this.frame = 0
			return
		}
		this.cleanup()
		this.index = index
		this.elapsed = 0
		this.lastTick = 0
		this.failure = ""
		this.complete = false
		this.scene = this.manifest.scenes[index]
		this.stage.replaceChildren()
		this.stage.dataset.sceneId = this.scene.id
		this.stage.dataset.sceneType = this.scene.type
		this.caption.textContent = this.scene.caption ?? ""
		this.imageReady = this.scene.type === "animation"
		const signal = this.events.signal
		if (this.scene.type === "picture") {
			const image = new Image()
			image.alt = this.scene.caption ?? `Scene ${index + 1}`
			image.addEventListener(
				"load",
				() => {
					this.imageReady = true
					this.synchronize()
				},
				{ signal },
			)
			image.addEventListener(
				"error",
				() => this.fail("The scene image is missing or could not be loaded. Retry or choose Next."),
				{ signal },
			)
			image.src = this.assetUrl(this.scene.asset_id)
			this.stage.append(image)
		} else {
			const video = document.createElement("video")
			video.playsInline = true
			video.setAttribute("aria-label", this.scene.caption ?? `Scene ${index + 1}`)
			this.addTrack(video, this.scene.asset_id)
			this.stage.append(video)
		}
		if (this.scene.narration_asset_id) {
			const audio = document.createElement("audio")
			audio.setAttribute("aria-label", "Scene narration")
			this.addTrack(audio, this.scene.narration_asset_id)
			this.stage.append(audio)
		}
		this.setSound()
		this.render()
		this.schedule()
	}
	private addTrack(track: HTMLMediaElement, id: string): void {
		track.preload = "auto"
		const signal = this.events.signal
		for (const name of ["canplay", "playing", "ended", "loadeddata"])
			track.addEventListener(name, () => this.synchronize(), { signal })
		track.addEventListener("waiting", () => this.synchronize(), { signal })
		track.addEventListener("stalled", () => this.synchronize(), { signal })
		track.addEventListener(
			"error",
			() => this.fail("The scene video or narration is missing or cannot be played. Retry or choose Next."),
			{ signal },
		)
		const url = this.assetUrl(id)
		track.src = track instanceof HTMLAudioElement ? `${url}${url.includes("?") ? "&" : "?"}stream=1` : url
		this.tracks.push(track)
	}
	private ready(): boolean {
		return this.imageReady && this.tracks.every((track) => track.ended || track.readyState >= 3)
	}
	private setSound(): void {
		for (const track of this.tracks)
			track.muted = this.muted || (track instanceof HTMLVideoElement && this.scene?.include_audio === false)
	}
	private play(): void {
		if (!this.scene || this.failure || this.complete) return
		this.hasStarted = true
		this.requested = true
		this.lastTick = 0
		this.synchronize()
	}
	pause(): void {
		this.requested = false
		this.lastTick = 0
		for (const track of this.tracks) track.pause()
		this.render()
	}
	private synchronize(): void {
		if (this.failure || this.complete) return
		if (!this.requested || !this.ready()) {
			for (const track of this.tracks) track.pause()
			this.lastTick = 0
		} else if (!this.starting && this.tracks.some((track) => !track.ended && track.paused)) {
			this.starting = true
			const generation = this.generation
			const tracks = this.tracks.filter((track) => !track.ended)
			void Promise.all(tracks.map((track) => track.play()))
				.then(() => {
					if (generation !== this.generation || !this.requested || !this.ready())
						for (const track of tracks) track.pause()
				})
				.catch((error: unknown) => {
					if (generation !== this.generation || !this.requested) return
					this.pause()
					if (!(error instanceof DOMException && error.name === "AbortError"))
						this.fail("Playback could not start. Retry the scene and press Play to allow sound.")
				})
				.finally(() => {
					if (generation !== this.generation) return
					this.starting = false
					this.render()
					this.schedule()
				})
		}
		this.render()
		this.schedule()
	}
	private schedule(): void {
		if (this.frame || !this.scene || this.complete || this.failure) return
		this.frame = requestAnimationFrame((time) => {
			this.frame = 0
			const running =
				this.requested &&
				this.ready() &&
				!this.starting &&
				this.tracks.every((track) => track.ended || !track.paused)
			if (running) {
				if (this.lastTick) this.elapsed += (time - this.lastTick) / 1000
				this.lastTick = time
			} else this.lastTick = 0
			this.render()
			if (
				running &&
				this.scene?.advance !== "manual" &&
				this.tracks.every((track) => track.ended) &&
				this.elapsed >= (this.scene?.duration_seconds ?? 0)
			) {
				void this.advance()
			} else if (this.requested) this.schedule()
		})
	}
	private async advance(): Promise<void> {
		if (this.moving || !this.scene || this.complete) return
		this.moving = true
		for (const track of this.tracks) track.pause()
		cancelAnimationFrame(this.frame)
		this.frame = 0
		try {
			await this.navigation.next()
		} catch {
			this.fail("Could not advance the story. Retry the scene.")
		} finally {
			this.moving = false
			this.render()
		}
	}
	private async navigate(index: number): Promise<void> {
		if (this.moving || index < 0 || index >= this.manifest.scenes.length) return
		this.moving = true
		if (this.complete) this.requested = true
		this.cleanup()
		try {
			await this.navigation.go(index)
		} catch {
			this.fail("Could not open the scene. Retry to try again.")
		} finally {
			this.moving = false
			this.render()
		}
	}
	private fail(message: string): void {
		this.failure = message
		this.pause()
	}
	private render(): void {
		const ready = this.ready()
		const state = this.failure
			? "error"
			: this.complete
				? "complete"
				: !ready
					? "loading"
					: this.requested
						? "playing"
						: this.hasStarted
							? "paused"
							: "ready"
		document.querySelector("main")!.setAttribute("data-playback-state", state)
		this.counter.textContent = `${Math.min(this.index + 1, this.manifest.scenes.length)} / ${this.manifest.scenes.length}`
		this.status.textContent = this.failure
			? "Playback stopped"
			: this.complete
				? "Story finished"
				: !ready
					? "Loading scene…"
					: !this.requested
						? this.hasStarted
							? "Paused"
							: "Ready to play"
						: this.scene?.advance === "manual"
							? "Choose Next when you’re ready"
							: "Playing"
		this.error.hidden = !this.failure
		this.error.textContent = this.failure
		this.retryButton.hidden = !this.failure
		this.playButton.textContent = this.complete
			? "Replay story"
			: this.requested
				? "Pause"
				: this.hasStarted
					? "Resume"
					: "Play story"
		this.playButton.disabled = this.moving || !!this.failure || (!ready && !this.requested && !this.complete)
		this.previousButton.disabled = this.moving || this.index === 0
		this.nextButton.disabled = this.moving || this.complete || !this.scene
		this.muteButton.textContent = this.muted ? "Unmute" : "Mute"
		this.muteButton.setAttribute("aria-pressed", String(this.muted))
		this.progress.hidden = this.scene?.advance === "manual"
		this.progress.value = this.complete
			? 1
			: Math.min(
					1,
					this.elapsed /
						(this.scene?.duration_seconds ??
							Math.max(
								1,
								...this.tracks.map((track) => (Number.isFinite(track.duration) ? track.duration : 0)),
							)),
				)
	}
	private cleanup(): void {
		this.generation++
		cancelAnimationFrame(this.frame)
		this.frame = 0
		this.events.abort()
		this.events = new AbortController()
		for (const track of this.tracks) {
			track.pause()
			track.removeAttribute("src")
			track.load()
		}
		this.tracks = []
		this.starting = false
	}
	dispose(): void {
		this.requested = false
		this.cleanup()
	}
}
