import "./player.css"
import { loadRuntimeConfig } from "../../runtime-config"
import { parseManifest, monogatariScript, COMIC_MIME } from "./manifest"
import { loadMonogatari } from "./monogatari"
import { ComicPlayback } from "./playback"

async function start() {
	const params = new URLSearchParams(location.search)
	document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark"
	const assetId = params.get("asset")
	if (!assetId) throw new Error("No comic strip was selected.")
	const config = await loadRuntimeConfig()
	const assetUrl = (id: string) => `${config.apiBaseUrl}/api/assets/${encodeURIComponent(id)}`
	const response = await fetch(assetUrl(assetId), { credentials: "same-origin", signal: AbortSignal.timeout(15000) })
	if (!response.ok) throw new Error("This comic strip is missing or you do not have access to it.")
	if (response.headers.get("content-type")?.split(";")[0] !== COMIC_MIME)
		throw new Error("The selected file is not a Clara comic strip.")
	const reader = response.body!.getReader()
	const chunks: Uint8Array[] = []
	let size = 0
	for (;;) {
		const { done, value } = await reader.read()
		if (done) break
		size += value.byteLength
		if (size > 1024 * 1024) {
			await reader.cancel()
			throw new Error("The story file is too large to play.")
		}
		chunks.push(value)
	}
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	const manifest = parseManifest(JSON.parse(new TextDecoder().decode(bytes)))
	const { default: engine, Action } = await loadMonogatari()
	const script = monogatariScript(manifest)
	const playback = new ComicPlayback(manifest, assetUrl, {
		next: () => engine.next(),
		go: async (index) => {
			engine.state({ label: "Start", step: index })
			await engine.run(script.Start[index])
		},
	})
	class ClaraScene extends Action {
		static id = "ClaraScene"
		static matchObject(statement: Record<string, unknown>) {
			return typeof statement.ClaraScene === "number"
		}
		private index: number
		constructor(statement: Record<string, unknown>) {
			super(statement)
			this.index = Number(statement.ClaraScene)
		}
		apply() {
			playback.enter(this.index)
			return Promise.resolve()
		}
		didApply() {
			return Promise.resolve({ advance: false })
		}
	}
	// Keep the script/action lifecycle, replacing game menus and default click-to-skip
	// with Clara's coordinated media action. Each iframe has its own engine registry.
	for (const action of engine.actions()) engine.unregisterAction(action.id)
	for (const component of engine.components())
		if (component.tag !== "visual-novel") engine.unregisterComponent(component.tag)
	engine.registerAction(ClaraScene)
	engine.settings({
		Name: "Clara comic strips",
		Version: "1",
		Label: "Start",
		ShowMainScreen: false,
		ServiceWorkers: false,
		Preload: false,
		AutoSave: 0,
		Skip: 0,
		Orientation: "any",
		AllowRollback: false,
		MultiLanguage: false,
		SplashScreenLabel: "",
		Storage: { Adapter: "SessionStorage", Store: "ClaraComicPreferences" },
	})
	engine.script(script)
	await engine.init("#monogatari")
}
void start().catch((error: unknown) => {
	document.getElementById("status")!.textContent = "Could not open the story"
	const alert = document.getElementById("error")!
	alert.hidden = false
	alert.textContent = error instanceof Error ? error.message : "Reload the player to try again."
})
