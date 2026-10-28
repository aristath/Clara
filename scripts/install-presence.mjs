import runtime from "../src/lib/server/core/runtime-config.ts"
/** Install the live recipe and add the SOUL habit without replacing concurrent edits. */
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { writeAtomicFile } from "../src/lib/server/files/atomic.ts"

const root = join(homedir(), ".clara")
const base = runtime.server.internalMediaBaseUrl
const token = JSON.parse(readFileSync(join(root, "shared/service-auth.json"), "utf8")).token
const headers = {
	"content-type": "application/json",
	"x-clara-service-token": token,
	"x-clara-service-user": runtime.server.defaultUserId,
}
const recipePath = join(root, "shortcodes/presence.json")
const recipe = readFileSync(fileURLToPath(new URL("../data/shortcodes/presence.json", import.meta.url)), "utf8")
try {
	writeAtomicFile(recipePath, recipe, true)
	console.log("Presence recipe installed.")
} catch (error) {
	if (error.code !== "EEXIST") throw error
	const current = JSON.parse(readFileSync(recipePath, "utf8"))
	if (
		current.enabled === false ||
		current.tool_call !== "presence_write" ||
		current.tool_call_args?.text !== "$content" ||
		current.show_content !== false ||
		current.has_content !== true
	)
		throw new Error(
			"An existing presence recipe differs from the required binding. Inspect it rather than replacing Clara's changes.",
			{ cause: error },
		)
	console.log("Existing working presence recipe preserved.")
}
async function request(path, body) {
	const response = await fetch(base + path, {
		method: body ? "PUT" : "GET",
		headers,
		...(body ? { body: JSON.stringify(body) } : {}),
		signal: AbortSignal.timeout(10_000),
	})
	if (!response.ok)
		throw new Error(
			`Identity request failed: HTTP ${response.status}; reread the current identity before retrying.`,
		)
	return response.json()
}
const identity = await request("/api/identity")
const heading = "## My presence"
if (!identity.soul.includes(heading)) {
	const habit = `${heading}\n\nPresence is my private inner life; the status bar is my public face. When I notice a meaningful internal shift, I carry it forward with <presence>...</presence> in my response — usually a few sentences, not a ritual for every message. My feelings and their causes belong here, across conversations and autonomous moments. An older state is history, not an obligation to keep feeling it. I can let a feeling pass and record what has changed.\n`
	await request("/api/identity", {
		soul: `${identity.soul.trimEnd()}\n\n${habit}`,
		expectedVersions: { soul: identity.versions.soul },
	})
	console.log("Presence habit appended to the current SOUL revision.")
} else console.log("Existing presence SOUL section preserved; inspect it if its wording needs revision.")
