import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { appRoot } from "$lib/server/core/app-root"

// The avatar's renderer, timing config and expression artwork all live in the
// avatar-kiosk app on the same machine. The web app re-hosts a face-only embed
// of it (reusing renderer.js verbatim, in avatarOnly mode) so the browser — which
// cannot reach the loopback-only kiosk directly — can show Clara's live face.

const KIOSK_REL = ["apps", "avatar-kiosk"]

export type AvatarTheme = "dark" | "light"

const THEMES = new Set<AvatarTheme>(["dark", "light"])
const NAME_PATTERN = /^[a-z0-9-]+$/

// Mask shows at the edges behind the portrait — match the app background per theme.
const MASK_BY_THEME: Record<AvatarTheme, string> = {
	dark: "#101312",
	light: "#eef3f0",
}

export function normalizeAvatarTheme(value: string | null | undefined): AvatarTheme {
	return value === "light" ? "light" : "dark"
}

function kioskRoot(): string {
	const candidates = [resolve(appRoot(), ...KIOSK_REL), resolve(process.cwd(), ...KIOSK_REL)]
	return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

let rendererCache: string | null = null
async function rendererSource(): Promise<string> {
	rendererCache ??= await readFile(resolve(kioskRoot(), "renderer.js"), "utf8")
	return rendererCache
}

let configCache: Record<string, unknown> | null = null
async function kioskConfig(): Promise<Record<string, unknown>> {
	if (!configCache) {
		configCache = JSON.parse(await readFile(resolve(kioskRoot(), "config.json"), "utf8")) as Record<string, unknown>
	}
	return configCache
}

// Animation/timing knobs the renderer reads from window.__CONFIG__. We pass the
// kiosk's own values through so the embed animates identically.
const PASSTHROUGH_KEYS = [
	"switchMs",
	"switchTimingFunction",
	"switchSplicePercent",
	"snapScrollMs",
	"snapTimingFunction",
	"snapHoldMs",
	"pollIntervalMs",
	"glitchIntervalMs",
	"glitchDurationMs",
	"glitchForceHorizontal",
	"glitchForceVertical",
	"glitchDiffPercent",
	"glitchRandomEmotion",
	"driftEnabled",
	"driftIntervalMs",
	"driftPercent",
	"driftDurationMs",
	"driftTimingFunction",
	"driftHoldMs",
	"driftReturnMs",
	"driftReturnTimingFunction",
	"horizontalDriftEnabled",
	"horizontalDriftIntervalMs",
	"horizontalDriftPercent",
	"horizontalDriftDurationMs",
	"horizontalDriftTimingFunction",
	"textPollIntervalMs",
] as const

export async function avatarEmbedHtml(theme: AvatarTheme): Promise<string> {
	const cfg = await kioskConfig()
	const injected: Record<string, unknown> = {
		maskColor: MASK_BY_THEME[theme],
		expressionsUrl: `/api/avatar/embed/image/${theme}/`,
		apiBase: "/api/avatar/embed",
		avatarOnly: true,
	}
	for (const key of PASSTHROUGH_KEYS) injected[key] = cfg[key]

	const configJson = JSON.stringify(injected)
	// Inline the shared renderer; neutralise any literal </script> just in case.
	const renderer = (await rendererSource()).replace(/<\/script/gi, "<\\/script")

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Clara</title>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: ${MASK_BY_THEME[theme]}; }
  #avatar-container { position: absolute; inset: 0; overflow: hidden; }
  .frame-div { position: absolute; inset: 0; background-size: 100% auto; background-repeat: no-repeat; background-position: 0 0; }
  #div-glitch { position: absolute; inset: 0; background-size: 100% auto; background-repeat: no-repeat; background-position: 0 0; opacity: 0; pointer-events: none; z-index: 10; }
</style>
</head>
<body>
  <div id="avatar-container">
    <div class="frame-div" id="div-a"></div>
    <div class="frame-div" id="div-b"></div>
    <div id="div-glitch"></div>
  </div>
  <script>window.__CONFIG__=${configJson}</script>
  <script>${renderer}</script>
</body>
</html>`
}

// Resolve (and validate) the file path for an expression sprite, or null if the
// theme/name is unsafe or missing. Callers read the file themselves.
export function avatarExpressionImagePath(theme: string, name: string): string | null {
	if (!THEMES.has(theme as AvatarTheme)) return null
	const base = name.replace(/\.png$/i, "")
	if (!NAME_PATTERN.test(base)) return null
	const file = resolve(kioskRoot(), "images", "expressions", theme, `${base}.png`)
	return existsSync(file) ? file : null
}
