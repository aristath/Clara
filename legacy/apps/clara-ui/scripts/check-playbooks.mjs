/* global document, innerWidth */
import assert from "node:assert/strict"
import { mkdir, writeFile } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve, join } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port, directory } = fixture,
	root = resolve(import.meta.dirname, "../../..")
const core = join(directory, "core"),
	userDir = join(directory, "user"),
	otherDir = join(directory, "other-user")
await mkdir(core)
await mkdir(userDir)
await mkdir(otherDir)
const store = (op, args = [], other = false) => {
	const reply = JSON.parse(
		execFileSync(join(root, ".bin/playbook-runtime"), [], {
			input:
				JSON.stringify({
					id: 1,
					request: {
						domain: "definitions",
						op,
						args,
						corePlaybookDir: core,
						userPlaybookDir: other ? otherDir : userDir,
					},
				}) + "\n",
			encoding: "utf8",
		}),
	).reply.value
	if (reply.error) throw Error(reply.error.message)
	return reply.value
}
store("create", ["alpha", "Alpha"])
store("create", ["beta", "Beta"])
store("create", ["alpha", "Other Alpha"], true)
store("create", ["broken", "Broken"])
for (const id of ["system-only", "overridden"]) {
	await mkdir(join(core, id))
	await writeFile(join(core, id, "playbook.json"), JSON.stringify({ name: "System " + id }))
	await writeFile(join(core, id, "playbook.js"), "// core definition")
}
await mkdir(join(userDir, "overridden"))
await writeFile(join(userDir, "overridden", "playbook.json"), JSON.stringify({ name: "User override" }))
await writeFile(join(userDir, "overridden", "playbook.js"), "// user definition")
store("writeFile", ["broken", "playbook.js", "("])
const original = store("readMeta", ["alpha"])
store("writeFile", [
	"alpha",
	"playbook.json",
	JSON.stringify({
		...original,
		description: "Original description",
		tags: ["one,tag", "two"],
		timeout: 120,
		custom: { keep: true },
	}),
])
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let levels = ["quick", "thorough"],
		failList = false,
		failSettings = false,
		failFiles = false,
		loseMeta = false,
		loseCreateFile = false,
		loseCreate = false,
		loseRun = false,
		failStop = false,
		switchOnWrite = false,
		activeProfile = "user-1",
		failWrite = false,
		loseWrite = false,
		active = false,
		runSocket,
		runSubscription,
		sequence = 0,
		completeRun = true,
		endWithoutStatus = false,
		replayMissing = false,
		holdFile = false,
		heldRead = Promise.withResolvers(),
		releaseRead = Promise.withResolvers()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (e) => {
		errors.push(e.message)
		console.error("Browser error:", e.message)
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		socket.send(JSON.stringify({ type: "hello", instance: "playbooks-fixture" }))
		socket.onMessage((raw) => {
			const request = JSON.parse(raw.toString())
			if (request.type !== "subscribe" || request.channel !== "playbook") return
			if (replayMissing) {
				active = false
				socket.send(JSON.stringify({ type: "subscribed", id: request.id, metadata: null }))
				return
			}
			runSocket = socket
			runSubscription = request.id
			socket.send(
				JSON.stringify({
					type: "subscribed",
					id: request.id,
					metadata: { runId: "run-1", assistantMessageId: null, originalAssistantMessageId: null },
				}),
			)
			const events = [
				{ type: "node:start", id: "step", label: "Fixture step" },
				{ type: "node:token", id: "step", text: "Native output" },
			]
			if (completeRun) events.push({ type: "done" })
			for (const event of events)
				socket.send(
					JSON.stringify({
						type: "data",
						id: request.id,
						seq: ++sequence,
						data: "data: " + JSON.stringify(event) + "\n\n",
					}),
				)
			if (completeRun || endWithoutStatus) {
				if (completeRun) active = false
				socket.send(JSON.stringify({ type: "end", id: request.id, seq: ++sequence }))
			}
		})
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({
				authenticated: true,
				activeUserId: activeProfile,
				users: [{ id: activeProfile, label: activeProfile }],
			})
		if (path === "/api/settings")
			return failSettings
				? json({ message: "Settings unavailable" }, 503)
				: json({ reasoningLevels: levels, defaultReasoningEffort: "thorough" })
		if (!path.startsWith("/api/playbooks")) return json([])
		if (method !== "GET" && switchOnWrite) {
			activeProfile = "user-2"
			switchOnWrite = false
		}
		if (request.headers()["x-clara-expected-user"] && request.headers()["x-clara-expected-user"] !== activeProfile)
			return json({ message: "Profile changed. Refresh this page before continuing." }, 409)
		if (method !== "GET") writes.push({ path, method, body: request.postData() ? request.postDataJSON() : null })
		const scopedStore = (op, args = []) => store(op, args, activeProfile === "user-2")
		try {
			if (path === "/api/playbooks") {
				if (method === "GET")
					return failList
						? json({ message: "List unavailable" }, 503)
						: json(scopedStore("list").sort((a, b) => a.name.localeCompare(b.name)))
				const created = scopedStore("create", ["new-playbook", request.postDataJSON().name])
				return loseCreate ? json({ message: "Creation reply interrupted" }, 503) : json(created, 201)
			}
			const [, id, kind, filename] = path.match(/^\/api\/playbooks\/([^/]+)(?:\/([^/]+))?(?:\/(.+))?$/) || []
			const file = filename ? decodeURIComponent(filename) : null
			if (kind === "run") {
				if (method === "GET") return json({ playbookRunId: active ? "run-1" : null })
				if (method === "DELETE") {
					if (failStop) return json({ message: "Stop unavailable" }, 503)
					active = false
					if (runSocket) {
						runSocket.send(
							JSON.stringify({
								type: "data",
								id: runSubscription,
								seq: ++sequence,
								data: 'data: {"type":"cancelled"}\n\n',
							}),
						)
						runSocket.send(JSON.stringify({ type: "end", id: runSubscription, seq: ++sequence }))
					}
					return route.fulfill({ status: 204 })
				}
				active = true
				return loseRun ? json({ message: "Run reply interrupted" }, 503) : json({ playbookRunId: "run-1" })
			}
			if (method !== "GET" && failWrite) return json({ message: "Write unavailable" }, 503)
			if (kind === "validate") {
				const definition = scopedStore("list").find((item) => item.id === id)
				return json({
					ok: !definition.invalid,
					errors: definition.invalid ? [definition.error] : [],
					warnings: [],
				})
			}
			if (kind === "meta") {
				const saved = scopedStore("updateMeta", [id, request.postDataJSON()])
				return loseMeta ? json({ message: "Metadata reply interrupted" }, 503) : json(saved)
			}
			if (kind === "files") {
				if (method === "GET") {
					if (!file && failFiles) return json({ message: "Files unavailable" }, 503)
					const result = file ? scopedStore("readFile", [id, file]) : scopedStore("files", [id])
					if (file === "playbook.js" && holdFile) {
						holdFile = false
						heldRead.resolve()
						await releaseRead.promise
					}
					return json(result)
				}
				if (method === "PUT") {
					const saved = scopedStore("writeFile", [id, file, request.postDataJSON().content])
					return loseWrite ? json({ message: "Reply interrupted" }, 503) : json(saved)
				}
				if (method === "POST") {
					const body = request.postDataJSON()
					const created = scopedStore("createFile", [id, body.name, body.content])
					return loseCreateFile ? json({ message: "File reply interrupted" }, 503) : json(created, 201)
				}
				scopedStore("deleteFile", [id, file])
				return json({ ok: true })
			}
			if (method === "DELETE") {
				scopedStore("delete", [id])
				return json({ ok: true })
			}
			const definition = scopedStore("list").find((item) => item.id === id)
			return definition ? json(definition) : json({ message: "Not found" }, 404)
		} catch (error) {
			return json({ message: error.message }, 400)
		}
	})
	await page.goto("http://127.0.0.1:" + port + "/playbooks")
	const selection = page.getByRole("combobox", { name: "Playbook", exact: true }),
		editor = page.getByRole("textbox", { name: "Playbook file", exact: true })
	await editor.waitFor()
	assert.equal(await selection.inputValue(), "alpha")
	assert.ok((await selection.textContent()).includes("Broken"))
	await page.getByRole("tab", { name: "Metadata", exact: true }).click()
	const name = page.getByRole("textbox", { name: "Name", exact: true })
	assert.equal(await name.inputValue(), "Alpha")
	await name.fill(" Alpha updated ")
	await page.getByRole("button", { name: "Save metadata", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	assert.deepEqual(store("readMeta", ["alpha"]).custom, { keep: true })
	assert.deepEqual(store("readMeta", ["alpha"]).tags, ["one,tag", "two"])
	assert.equal(store("readMeta", ["alpha"]).name, "Alpha updated")
	await page.getByRole("tab", { name: "Files", exact: true }).click()
	await editor.fill("// edited by native UI\n")
	failWrite = true
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Write unavailable", { exact: true }).first().waitFor()
	assert.ok((await editor.textContent()).includes("edited"))
	failWrite = false
	loseWrite = true
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	assert.equal(store("readFile", ["alpha", "playbook.js"]).content, "// edited by native UI\n")
	loseWrite = false
	await editor.fill("// retained draft\n")
	await page.reload()
	await editor.waitFor()
	assert.ok((await editor.textContent()).includes("retained draft"))
	page.once("dialog", (dialog) => dialog.dismiss())
	await selection.selectOption("beta")
	assert.equal(await selection.inputValue(), "alpha")
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	await page.getByRole("button", { name: "New file", exact: true }).click()
	await page.getByRole("textbox", { name: "New file name", exact: true }).fill("prompt.md")
	await page.getByRole("button", { name: "Create file", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(
		await page.getByRole("combobox", { name: "Playbook file selection", exact: true }).inputValue(),
		"prompt.md",
	)
	await editor.fill("New prompt")
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	assert.equal(store("readFile", ["alpha", "prompt.md"]).content, "New prompt")
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Delete file", exact: true }).click()
	await page.waitForFunction(
		() =>
			!Array.from(document.querySelectorAll('[aria-label="Playbook file selection"] option')).some(
				(option) => option.value === "prompt.md",
			),
	)
	await page.getByRole("tab", { name: "Run", exact: true }).click()
	assert.equal(await page.getByRole("combobox", { name: "Reasoning level", exact: true }).inputValue(), "thorough")
	await page.getByRole("combobox", { name: "Reasoning level", exact: true }).selectOption("quick")
	await page
		.getByRole("textbox", { name: "Run inputs", exact: true })
		.fill('{"prompt":"hello","entities":["one"],"audio":false}')
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page.getByText("done", { exact: true }).waitFor()
	assert.equal(
		writes.findLast((write) => write.path.endsWith("/run") && write.method === "POST").body.reasoning_effort,
		"quick",
	)
	assert.ok((await page.getByLabel("Run log", { exact: true }).textContent()).includes("-- done --"))
	assert.equal(await page.getByLabel("Live output", { exact: true }).textContent(), "Native output")
	replayMissing = true
	const acceptedBefore = writes.filter((write) => write.path.endsWith("/run") && write.method === "POST").length
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page
		.getByText("No active run. Check saved Runs before starting another run.", { exact: true })
		.first()
		.waitFor()
	page.once("dialog", (dialog) => dialog.dismiss())
	await page.getByRole("button", { name: "Run", exact: true }).click()
	assert.equal(
		writes.filter((write) => write.path.endsWith("/run") && write.method === "POST").length,
		acceptedBefore + 1,
	)
	replayMissing = false
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page.getByText("done", { exact: true }).waitFor()
	completeRun = false
	endWithoutStatus = true
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page
		.getByText("Run connection ended before its final status. Reconnect or check saved Runs.", { exact: true })
		.waitFor()
	endWithoutStatus = false
	await page.getByRole("button", { name: "Reconnect run", exact: true }).click()
	await page.getByRole("button", { name: "Stop", exact: true }).waitFor()
	await page.getByRole("button", { name: "Stop", exact: true }).click()
	await page.getByText("cancelled", { exact: true }).waitFor()

	await selection.selectOption("broken")
	await page.getByRole("tab", { name: "Files", exact: true }).click()
	await editor.waitFor()
	await page.waitForFunction(
		() => document.querySelector(".playbooks-page clara-code-editor .cm-content").textContent === "(",
	)
	await editor.fill("// repaired definition\n")
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	const options = async (action) => {
		await page.getByRole("button", { name: "Playbook options", exact: true }).click()
		await page.getByRole("dialog").getByRole("button", { name: action, exact: true }).click()
	}
	await options("Check references")
	await page.getByText("Validation passed", { exact: true }).first().waitFor()
	levels = []
	await options("Refresh playbooks")
	await page.getByRole("tab", { name: "Run", exact: true }).click()
	await page.waitForFunction(
		() => document.querySelector('[aria-label="Reasoning level"]').closest("label").style.display === "none",
	)
	await page.getByRole("textbox", { name: "Run inputs", exact: true }).fill('["invalid"]')
	const before = writes.filter((write) => write.path.endsWith("/run") && write.method === "POST").length
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page.getByText("inputs must be an object", { exact: false }).first().waitFor()
	assert.equal(writes.filter((write) => write.path.endsWith("/run") && write.method === "POST").length, before)
	await page.getByRole("textbox", { name: "Run inputs", exact: true }).fill("")
	completeRun = true
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page.getByText("done", { exact: true }).waitFor()
	assert.equal(
		Object.hasOwn(
			writes.findLast((write) => write.path.endsWith("/run") && write.method === "POST").body,
			"reasoning_effort",
		),
		false,
	)
	failList = true
	await options("Refresh playbooks")
	await page.getByText("List unavailable", { exact: true }).waitFor()
	assert.equal(await selection.isVisible(), true)
	failList = false
	await page.getByRole("button", { name: "Retry playbooks", exact: true }).click()
	await page.getByText("List unavailable", { exact: true }).waitFor({ state: "hidden" })

	// Run settings fail independently of the definitions/editor.
	failSettings = true
	await page.reload()
	await editor.waitFor()
	await page.getByRole("tab", { name: "Run", exact: true }).click()
	await page.getByText("Settings unavailable", { exact: true }).waitFor()
	assert.equal(await selection.inputValue(), "alpha")
	failSettings = false
	await page.getByRole("button", { name: "Retry run settings", exact: true }).click()
	await page.getByText("Settings unavailable", { exact: true }).waitFor({ state: "hidden" })
	// A run accepted before its reply failed is reconnected, never posted twice.
	completeRun = false
	loseRun = true
	const runPosts = () => writes.filter((write) => write.path.endsWith("/run") && write.method === "POST").length
	const runBefore = runPosts()
	await page.getByRole("button", { name: "Run", exact: true }).click()
	await page.getByRole("button", { name: "Stop", exact: true }).waitFor()
	await page.getByText("Native output", { exact: true }).waitFor()
	assert.equal(runPosts(), runBefore + 1)
	failStop = true
	await page.getByRole("button", { name: "Stop", exact: true }).click()
	await page.getByText("Stop unavailable", { exact: true }).first().waitFor()
	assert.equal(active, true)
	failStop = false
	loseRun = false
	await page.reload()
	await page.getByRole("tab", { name: "Run", exact: true }).click()
	await page.getByRole("button", { name: "Stop", exact: true }).waitFor()
	assert.equal(runPosts(), runBefore + 1)
	await page.getByRole("button", { name: "Stop", exact: true }).click()
	await page.getByText("cancelled", { exact: true }).waitFor()
	assert.equal(
		(await page.getByLabel("Run log", { exact: true }).textContent()).split("-- cancelled --").length - 1,
		1,
	)
	// A read started before saving cannot restore its stale contents over the save.
	await page.getByRole("tab", { name: "Files", exact: true }).click()
	holdFile = true
	await options("Refresh playbooks")
	await heldRead.promise
	await editor.fill("// saved after background read")
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	releaseRead.resolve()
	await page.waitForFunction(() => !document.querySelector(".playbooks-page")._x_dataStack[0].loading)
	assert.equal(await editor.textContent(), "// saved after background read")
	// Canonical metadata recovers a lost reply; empty fields remove optional keys.
	await page.getByRole("tab", { name: "Metadata", exact: true }).click()
	await name.fill("   ")
	await page.getByRole("textbox", { name: "Description", exact: true }).fill("")
	await page.getByRole("textbox", { name: "Tags", exact: true }).fill("")
	await page.getByRole("spinbutton", { name: "Timeout (seconds)", exact: true }).fill("0")
	await page.getByRole("textbox", { name: "Working directory (cwd)", exact: true }).fill(" ")
	loseMeta = true
	await page.getByRole("button", { name: "Save metadata", exact: true }).click()
	await page.getByText("Saved", { exact: true }).first().waitFor()
	loseMeta = false
	const cleared = store("readMeta", ["alpha"])
	assert.equal(cleared.name, "Untitled playbook")
	for (const key of ["description", "tags", "timeout", "cwd"]) assert.equal(Object.hasOwn(cleared, key), false)
	assert.deepEqual(cleared.custom, { keep: true })
	await page.getByRole("tab", { name: "Files", exact: true }).click()
	assert.equal(await page.getByRole("button", { name: "Delete file", exact: true }).isVisible(), false)
	loseCreateFile = true
	await page.getByRole("button", { name: "New file", exact: true }).click()
	await page.getByRole("textbox", { name: "New file name", exact: true }).fill("recovered.md")
	await page.getByRole("button", { name: "Create file", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	await page.getByText("File available.", { exact: true }).first().waitFor()
	loseCreateFile = false
	assert.equal(store("readFile", ["alpha", "recovered.md"]).content, "")
	// Normal create and confirmed delete, then an interrupted create with no replay.
	await options("New playbook")
	await page.waitForFunction(() => document.querySelector('[aria-label="Playbook"]').value === "new-playbook")
	await page.getByRole("button", { name: "Playbook options", exact: true }).click()
	page.once("dialog", (dialog) => dialog.dismiss())
	await page.getByRole("dialog").getByRole("button", { name: "Delete playbook", exact: true }).click()
	assert.ok(store("list").some((item) => item.id === "new-playbook"))
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("dialog").getByRole("button", { name: "Delete playbook", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(
		store("list").some((item) => item.id === "new-playbook"),
		false,
	)
	loseCreate = true
	const creates = () => writes.filter((write) => write.path === "/api/playbooks" && write.method === "POST").length
	const createBefore = creates()
	await options("New playbook")
	await page.getByText("Creation not confirmed.", { exact: false }).first().waitFor()
	await page.getByRole("button", { name: "Close playbook options", exact: true }).click()
	await page.reload()
	await editor.waitFor()
	assert.equal(creates(), createBefore + 1)
	assert.equal(await page.evaluate(() => !!sessionStorage.getItem("clara-ui-playbooks-create:user-1")), true)
	await selection.selectOption("new-playbook")
	await page.waitForFunction(() => !sessionStorage.getItem("clara-ui-playbooks-create:user-1"))
	loseCreate = false
	// Core-only definitions remain protected; removing a user override reveals the core.
	await selection.selectOption("system-only")
	await page.getByRole("heading", { name: "System system-only", exact: true }).waitFor()
	await page.getByRole("button", { name: "Playbook options", exact: true }).click()
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("dialog").getByRole("button", { name: "Delete playbook", exact: true }).click()
	await page
		.getByRole("dialog")
		.getByText('Playbook "system-only" is core and cannot be deleted from the app', { exact: true })
		.waitFor()
	await page.getByRole("button", { name: "Close playbook options", exact: true }).click()
	assert.ok(store("list").some((item) => item.id === "system-only"))
	await selection.selectOption("overridden")
	await page.getByRole("heading", { name: "User override", exact: true }).waitFor()
	await page.getByRole("button", { name: "Playbook options", exact: true }).click()
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("dialog").getByRole("button", { name: "Delete playbook", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(store("list").find((item) => item.id === "overridden").name, "System overridden")
	await selection.selectOption("overridden")
	await page.getByRole("heading", { name: "System overridden", exact: true }).waitFor()
	// A failed file list leaves metadata usable and can be retried separately.
	failFiles = true
	await page.reload()
	await selection.waitFor()
	await page.getByRole("tab", { name: "Metadata", exact: true }).click()
	await name.waitFor()
	assert.equal(await name.inputValue(), "Beta")
	await page.getByRole("tab", { name: "Files", exact: true }).click()
	await page
		.getByRole("region", { name: "Playbook files", exact: true })
		.getByText("Files unavailable", { exact: true })
		.waitFor()
	failFiles = false
	await page.getByRole("button", { name: "Retry files", exact: true }).click()
	await editor.waitFor()
	// Damaged draft survives recovery and does not prevent a healthy definition loading.
	await page.evaluate(() => sessionStorage.setItem("clara-ui-playbooks:user-1:alpha", "{broken draft"))
	await page.reload()
	await editor.waitFor()
	await selection.selectOption("alpha")
	await page.getByText("Saved drafts could not be read.", { exact: false }).first().waitFor()
	assert.equal(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some(
				(key) =>
					key.startsWith("clara-ui-playbooks:user-1:alpha:recovery:") &&
					sessionStorage.getItem(key) === "{broken draft",
			),
		),
		true,
	)
	await editor.fill("// scoped draft")
	switchOnWrite = true
	await page.getByRole("button", { name: "Save file", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".playbooks-page h2")?.textContent === "Other Alpha")
	assert.notEqual(store("readFile", ["alpha", "playbook.js"]).content, "// scoped draft")
	assert.notEqual(store("readFile", ["alpha", "playbook.js"], true).content, "// scoped draft")
	assert.deepEqual(errors, [])
	// Return to the original fixture account for responsive checks.
	activeProfile = "user-1"
	await page.reload()
	await editor.waitFor()
	await page.getByRole("tab", { name: "Run", exact: true }).click()
	await page.keyboard.press("ArrowLeft")
	assert.equal(await page.getByRole("tab", { name: "Metadata", exact: true }).getAttribute("aria-selected"), "true")
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	await page.screenshot({ path: "/tmp/clara-native-playbooks-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-playbooks-phone.png" })
	assert.deepEqual(errors, [])
	console.log(
		"PASS: Go-backed definition/file CRUD and core fallback, metadata normalization, protected files, drafts and damaged-record retention, settings isolation, lost replies without replay, stale-read and profile races, run/reconnect/stop, keyboard tabs and 320/390/1280px layouts.",
	)
} finally {
	await fixture.close()
}
