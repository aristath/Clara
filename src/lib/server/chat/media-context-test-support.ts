import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import runtime from "../core/runtime-config"
import { saveAssetBuffer } from "./assets"

export const contextPNG = readFileSync("packages/media/testdata/processing/source.png")
export const contextPNGURL = `data:image/png;base64,${contextPNG.toString("base64")}`
export function seedContextImage(id: string) {
	return saveAssetBuffer(contextPNG, { id, filename: `${id}.png`, mimeType: "image/png" })
}
export function seedContextVideo(path: string): string {
	const file = join(CLARA_DIR, path)
	mkdirSync(dirname(file), { recursive: true })
	writeFileSync(file, "workspace attachment fixture")
	return `${runtime.server.internalMediaBaseUrl}/api/chat/media?path=${encodeURIComponent(path)}&user=user-1`
}
