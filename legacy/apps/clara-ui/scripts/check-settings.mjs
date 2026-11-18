/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { isDeepStrictEqual } from "node:util"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port } = fixture
const validate = (op, value) => {
	const result = JSON.parse(
		execFileSync(resolve(import.meta.dirname, "../../../.bin/core-test-owner"), ["--library", "settings"], {
			input: JSON.stringify({ id: 1, request: { op, value, microphones: 2, workspace: "/fixture/user-1" } }) + "\n",
			encoding: "utf8",
		}),
	).reply.value
	if (result.error) throw Error(result.error)
	return result.result
}
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let profile = "user-1",
		loseSave = false,
		failSettings = false,
		failSoundValidation = false,
		failWrite = false,
		loseSound = false,
		loseTemplate = false,
		loseRule = false,
		switchOnWrite = false,
		switchAfterWrite = false,
		loseRestore = false,
		loseRuleMutation = false,
		loseDecision = false,
		failDecision = false,
		previews = 0,
		holdHost = false,
		heldHost = Promise.withResolvers(),
		releaseHost = Promise.withResolvers(),
		voiceOwned = false,
		recording = Promise.withResolvers(),
		holdTemplate = false,
		heldTemplate = Promise.withResolvers(),
		releaseTemplate = Promise.withResolvers()
	const settings = {
		llmBaseUrl: "http://unused.invalid",
		llmApiKey: "fixture-key",
		defaultModel: "fixture",
		contextSize: 8192,
		mcpServers: [
			{
				name: "example",
				title: "Example server",
				description: "Fixture MCP",
				transport: "http",
				url: "http://unused.invalid/mcp",
				headers: { Authorization: "fixture-header" },
				group: "preserve",
			},
		],
		workspace: "/fixture/user-1",
		audioInputDevices: ["missing-mic"],
		audioOutputDevices: ["missing-output"],
		reasoningLevels: ["low", "high"],
		defaultReasoningEffort: "low",
		presenceContextMessages: 4,
		soulUpdate: { enabled: false },
	}
	const definition = {
			modules: { "SOUL-CORE.md": "# Soul", "SOUL-CORE-SUBCONSCIOUS.md": "# Private" },
			compositions: {
				chat: ["SOUL-CORE.md"],
				subconscious: ["SOUL-CORE-SUBCONSCIOUS.md"],
				autonomy: ["SOUL-CORE-SUBCONSCIOUS.md"],
			},
		},
		identity = { soul: "# Soul", soulDefinition: definition, user: "# User", versions: { soul: 1, user: 1 } }
	let catalog = {
		revision: "1",
		recordings: [
			{
				id: "a",
				file: "one.wav",
				folder: "voice",
				name: "chuckle",
				description: "A warm chuckle",
				performer: "Fixture",
				enabled: true,
			},
			{
				id: "b",
				file: "two.wav",
				folder: "voice",
				name: "sigh",
				description: "A quiet sigh",
				performer: "Fixture",
				enabled: false,
			},
		],
		presets: [{ name: "calm", description: "A pause", sequence: "chuckle pause-1s", enabled: true, loop: true }],
	}
	let template = {
		model: "fixture",
		template: "{{ messages }}",
		enabled: false,
		revision: "1",
		path: "/fixture/model-templates/fixture.jinja",
		original: "{{ messages }}",
		supported: true,
	}
	const preferences = { "user-1": { workspace: settings.workspace }, "user-2": { workspace: "/fixture/user-2" } },
		userText = { "user-1": identity.user, "user-2": "# Mary user" }
	const wav = Buffer.alloc(1644)
	wav.write("RIFF", 0)
	wav.writeUInt32LE(1636, 4)
	wav.write("WAVEfmt ", 8)
	wav.writeUInt32LE(16, 16)
	wav.writeUInt16LE(1, 20)
	wav.writeUInt16LE(1, 22)
	wav.writeUInt32LE(8000, 24)
	wav.writeUInt32LE(16000, 28)
	wav.writeUInt16LE(2, 32)
	wav.writeUInt16LE(16, 34)
	wav.write("data", 36)
	wav.writeUInt32LE(1600, 40)
	const templateTwo = { ...template, model: "fixture-2", template: "Second model template" }
	const histories = {
		user: [{ version: 1, content: identity.user, updatedAt: Date.now() }],
		soul: [
			{
				version: 1,
				content: identity.soul,
				soulDefinition: JSON.parse(JSON.stringify(identity.soulDefinition)),
				updatedAt: Date.now(),
			},
		],
	}
	const rules = []
	const runHistory = {}

	page.on("console", (message) => {
		if (message.type() === "warning" && message.text().includes("Alpine")) console.error(message.text())
	})
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.stack)
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => socket.close())
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			url = new URL(request.url()),
			path = url.pathname,
			method = request.method(),
			json = (body, status = 200) => route.fulfill({ json: body, status })
		if (path === "/api/auth/status")
			return json({
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: profile }] : [],
			})
		const readOnly = [
			"/api/settings/device/normalize",
			"/api/audio/sounds/validate",
			"/api/audio/sounds/confirm",
		].includes(path)
		if (method !== "GET" && !readOnly && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		if (request.headers()["x-clara-expected-user"] && request.headers()["x-clara-expected-user"] !== profile)
			return json({ message: "Profile changed. Refresh settings before continuing." }, 409)
		if (!profile) return json({ message: "Sign in" }, 401)
		if (method !== "GET" && !readOnly) writes.push({ path, method, body: request.postDataJSON() })
		if (path === "/api/settings/device/normalize") return json(validate("normalize-device", request.postDataJSON()))
		if (path === "/api/audio/sounds/confirm") {
			const { revision: inputRevision, ...input } = request.postDataJSON(),
				{ revision: savedRevision, ...saved } = catalog
			void inputRevision
			void savedRevision
			return json({ matched: isDeepStrictEqual(input, saved), catalog })
		}
		if (path === "/api/audio/sounds/validate") {
			if (failSoundValidation) return json({ message: "Sound validation temporarily unavailable" }, 503)
			const result = JSON.parse(
				execFileSync(resolve(import.meta.dirname, "../../../.bin/core-test-owner"), ["--library", "sounds"], {
					input:
						JSON.stringify({ id: 1, request: { op: "validate-sequence", ...request.postDataJSON() } }) +
						"\n",
					encoding: "utf8",
				}),
			).reply.value
			return result.error ? json({ message: result.error }, result.status ?? 400) : json(result.result)
		}
		if (path === "/api/settings")
			return failSettings
				? json({ message: "Settings unavailable" }, 503)
				: json({ ...settings, ...preferences[profile] })
		if (path === "/api/identity") {
			if (method === "GET") return json({ ...identity, user: userText[profile] })
			const input = request.postDataJSON()
			if (input.user !== undefined) {
				identity.user = input.user
				userText[profile] = input.user
				identity.versions.user++
				histories.user.push({ version: identity.versions.user, content: identity.user, updatedAt: Date.now() })
			}
			if (input.soul) {
				identity.soulDefinition = input.soul
				identity.soul = input.soul.modules["SOUL-CORE.md"]
				identity.versions.soul++
				histories.soul.push({
					version: identity.versions.soul,
					content: identity.soul,
					soulDefinition: JSON.parse(JSON.stringify(identity.soulDefinition)),
					updatedAt: Date.now(),
				})
			}
			return json({ ok: true, versions: identity.versions })
		}
		if (path === "/api/settings/device" || path === "/api/settings/user-preferences") {
			if (failWrite) return json({ message: "Settings write unavailable" }, 503)
			const normalized = validate(
				path === "/api/settings/device" ? "validate-device" : "validate-user",
				request.postDataJSON(),
			)
			Object.assign(settings, normalized)
			if (path === "/api/settings/user-preferences") Object.assign(preferences[profile], normalized)
			if (switchAfterWrite) {
				profile = "user-2"
				switchAfterWrite = false
			}
			return loseSave ? json({ message: "Save reply interrupted" }, 503) : json({ ok: true })
		}
		if (path === "/api/memory/configuration")
			return json({
				engine: "songya",
				store: "/fixture/memory",
				model: "fixture-embedding",
				base_url: "http://unused.invalid",
				config: "/fixture/memory/songya.json",
				incomplete: false,
				owners: [profile, "clara"],
			})
		if (path === "/api/health") return json({ llm: { healthy: true, models: ["fixture", "other"] } })
		if (path === "/api/tools")
			return json({
				tools: [
					{ name: "read_file", source: "builtin", category: "Files", description: "Read files" },
					{ name: "mcp__example__lookup", source: "mcp", serverName: "example", description: "Lookup" },
				],
				mcp: {},
			})
		if (path === "/api/audio/outputs")
			return json({ outputs: [{ id: "speaker", label: "Speaker", available: true, isDefault: true }] })
		if (path === "/api/audio/inputs")
			return json({
				inputs: [{ id: "mic", label: "Microphone", available: true, isDefault: true, muted: false }],
				transcriptionInstances: 2,
			})
		if (path === "/api/audio/breathing") return json({ status: { playing: false } })
		if (path === "/api/audio/voice") {
			if (method === "DELETE") voiceOwned = false
			return json({
				owned: voiceOwned,
				phase: voiceOwned ? "listening" : "idle",
				partial: voiceOwned ? "Fixture voice" : "",
			})
		}
		if (path === "/api/audio/record") {
			if (method === "DELETE") {
				recording.resolve({
					ok: true,
					assetId: "microphone-fixture",
					transcript: "Fixture transcription",
					peak: 0.5,
				})
				return json({ ok: true })
			}
			return json(await recording.promise)
		}
		if (path === "/api/assets/microphone-fixture") return route.fulfill({ contentType: "audio/wav", body: wav })
		if (path === "/api/audio/playback") return json({ ok: true })
		if (path.startsWith("/api/audio/sounds/playback")) {
			if (method === "POST" && holdHost) {
				holdHost = false
				heldHost.resolve()
				await releaseHost.promise
			}
			try {
				return await json({ ok: true, looping: method === "POST" })
			} catch (error) {
				if (!request.failure()) throw error
			}
			return
		}
		if (path === "/api/audio/sounds") {
			if (method === "GET") return json(catalog)
			catalog = { ...request.postDataJSON(), revision: String(Number(catalog.revision) + 1) }
			return loseSound ? json({ message: "Sound reply interrupted" }, 503) : json(catalog)
		}
		if (path === "/api/audio/sounds/recording") return route.fulfill({ contentType: "audio/wav", body: wav })
		if (path === "/api/audio/sounds/preview") {
			previews++
			return json({
				audioBase64: wav.toString("base64"),
				durationSeconds: 0.1,
				steps: [{ type: "sound", name: "chuckle", recordingId: "a", startSeconds: 0, endSeconds: 0.1 }],
			})
		}
		if (path === "/api/settings/compaction/models")
			return json({ models: [{ id: "unloaded", name: "Unloaded fixture" }] })
		if (path === "/api/settings/model-templates") {
			if (method === "GET") {
				if (holdTemplate) {
					holdTemplate = false
					heldTemplate.resolve()
					await releaseTemplate.promise
				}
				return json({
					models: [
						{ id: "fixture", name: "Fixture model", supported: true },
						{ id: "fixture-2", name: "Second fixture model", supported: true },
						{ id: "unsupported", name: "Unsupported model", supported: false },
					],
					document:
						url.searchParams.get("model") === "fixture-2"
							? templateTwo
							: url.searchParams.get("model")
								? template
								: null,
				})
			}
			const body = request.postDataJSON()
			if (body.action === "preview") return json({ prompt: "Rendered fixture prompt", count: 12 })
			if (body.revision !== template.revision) return json({ message: "Template revision changed" }, 409)
			template = {
				...template,
				template: body.template,
				enabled: body.enabled,
				revision: String(Number(template.revision) + 1),
			}
			return loseTemplate ? json({ message: "Template reply interrupted" }, 503) : json(template)
		}
		if (path.startsWith("/api/automations/runs/")) {
			const parts = path.split("/"),
				id = parts.at(-2),
				action = parts.at(-1),
				run = Object.values(runHistory)
					.flat()
					.find((item) => item.id === id)
			if (failDecision) return json({ message: "Decision unavailable" }, 503)
			run.status = action === "deny" ? "denied" : action === "cancel" ? "cancelled" : "executed"
			return loseDecision ? json({ message: "Decision reply interrupted" }, 503) : json(run)
		}
		if (path.startsWith("/api/automations/")) {
			const parts = path.split("/"),
				id = parts[3],
				rule = rules.find((item) => item.id === id)
			if (parts[4] === "runs") return json({ runs: runHistory[id] ?? [] })
			if (!rule) return json({ message: "Rule not found" }, 404)
			if (method === "GET") return json(rule)
			const body = request.postDataJSON()
			const expected =
				method === "DELETE" ? Number(url.searchParams.get("expected_revision")) : body.expected_revision
			if (expected !== rule.revision) return json({ message: "automation_revision_conflict" }, 409)
			if (method === "DELETE") rule.archived_at = Date.now()
			else if (parts[4] === "restore") rule.archived_at = null
			else {
				const { expected_revision: _expected, ...patch } = body
				Object.assign(rule, patch)
			}
			rule.revision++
			return loseRuleMutation ? json({ message: "Rule mutation reply interrupted" }, 503) : json(rule)
		}
		if (path === "/api/automations") {
			if (method === "GET")
				return json({
					automations: rules.filter(
						(rule) =>
							url.searchParams.get("archived") === "all" ||
							(url.searchParams.get("archived") === "archived"
								? rule.archived_at !== null
								: rule.archived_at === null),
					),
					timeZone: "Europe/Athens",
				})
			const body = request.postDataJSON(),
				rule = {
					...body,
					id: "rule-" + (rules.length + 1),
					revision: 1,
					created_at: Date.now(),
					updated_at: Date.now(),
					archived_at: null,
					last_fired_at: null,
					created_by: "fixture",
				}
			rules.push(rule)
			return loseRule ? json({ message: "Rule reply interrupted" }, 503) : json(rule, 201)
		}
		if (path === "/api/identity/versions") {
			const target = url.searchParams.get("target")
			return json({ versions: [...histories[target]].reverse(), nextVersion: identity.versions[target] + 1 })
		}
		if (path === "/api/identity/restore") {
			const body = request.postDataJSON(),
				entry = histories[body.target].find((item) => item.version === body.version)
			if (body.expectedVersion !== identity.versions[body.target])
				return json({ message: "Identity changed" }, 409)
			if (body.target === "user") {
				identity.user = entry.content
				userText[profile] = entry.content
			} else {
				identity.soul = entry.content
				identity.soulDefinition = JSON.parse(JSON.stringify(entry.soulDefinition))
			}
			identity.versions[body.target]++
			histories[body.target].push({ ...entry, version: identity.versions[body.target], updatedAt: Date.now() })
			return loseRestore ? json({ message: "Restore reply interrupted" }, 503) : json({ ok: true })
		}
		return json([])
	})
	await page.goto(`http://127.0.0.1:${port}/settings`)
	const main = page.locator(".settings-page"),
		section = async (key) => {
			const tab = page.locator("#settings-tab-" + key)
			await tab.click()
			await page.waitForURL("**/settings/" + (key === "sounds" ? "sound-library" : key))
			await page.waitForFunction(
				(key) => document.getElementById("settings-tab-" + key).getAttribute("aria-selected") === "true",
				key,
			)
		}
	await page.getByRole("textbox", { name: "Base URL", exact: true }).waitFor()
	const status = async (text) =>
		main
			.getByRole("status")
			.filter({ hasText: new RegExp("^" + text + "$") })
			.waitFor()
	assert.equal(new URL(page.url()).pathname, "/settings/runtime")
	assert.equal(await page.getByRole("combobox", { name: "Settings section", exact: true }).count(), 0)
	const destinations = [
		["Runtime", "runtime"],
		["Sound library", "sound-library"],
		["Model templates", "model-templates"],
		["Identity", "identity"],
		["Automation", "automation"],
		["Memory", "memory"],
		["Compaction", "compaction"],
		["Tools", "tools"],
		["Raw", "raw"],
	]
	assert.equal(await page.getByRole("tab").count(), destinations.length)
	for (const [label, slug] of destinations) {
		await page.goto(`http://127.0.0.1:${port}/settings/${slug}`)
		await page.getByRole("tabpanel", { name: label, exact: true }).waitFor()
		assert.equal(await page.getByRole("tab", { name: label, exact: true }).getAttribute("aria-selected"), "true")
		assert.equal(
			await page.getByRole("tab", { name: label, exact: true }).getAttribute("href"),
			`/settings/${slug}`,
		)
		assert.equal(await page.title(), `${label} settings · Clara`)
	}
	await section("runtime")
	const initialWrites = writes.length,
		workspace = page.getByRole("textbox", { name: "Workspace", exact: true }),
		key = page.getByLabel("API key", { exact: true })
	await workspace.fill("/fixture/tab-navigation-draft")
	await key.fill("unsaved-tab-navigation-key")
	await section("identity")
	await page.goBack()
	await page.waitForURL("**/settings/runtime")
	assert.equal(
		await page.getByRole("tab", { name: "Runtime", exact: true }).evaluate((tab) => tab === document.activeElement),
		true,
	)
	assert.equal(await workspace.inputValue(), "/fixture/tab-navigation-draft")
	assert.equal(await key.inputValue(), "unsaved-tab-navigation-key")
	await page.goForward()
	await page.waitForURL("**/settings/identity")
	await section("runtime")
	await page.getByRole("tab", { name: "Runtime", exact: true }).press("ArrowRight")
	await page.waitForURL("**/settings/sound-library")
	assert.equal(
		await page
			.getByRole("tab", { name: "Sound library", exact: true })
			.evaluate((tab) => tab === document.activeElement),
		true,
	)
	await page.getByRole("tab", { name: "Sound library", exact: true }).press("End")
	await page.waitForURL("**/settings/raw")
	await page.getByRole("tab", { name: "Raw", exact: true }).press("Home")
	await page.waitForURL("**/settings/runtime")
	assert.equal(await workspace.inputValue(), "/fixture/tab-navigation-draft")
	assert.equal(await key.inputValue(), "unsaved-tab-navigation-key")
	assert.equal(
		await page.evaluate(() =>
			sessionStorage.getItem("clara-ui-settings:user-1").includes("unsaved-tab-navigation-key"),
		),
		false,
	)
	assert.equal(writes.length, initialWrites, "tab and history navigation never save settings")
	const leave = new Promise((resolve) =>
		page.once("dialog", async (dialog) => {
			await dialog.dismiss()
			resolve()
		}),
	)
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("clara-navigate", { detail: { url: "/more" } })))
	await leave
	assert.equal(new URL(page.url()).pathname, "/settings/runtime", "leaving settings still protects the draft")
	await main.getByRole("button", { name: "Reset", exact: true }).click()
	await page.evaluate(() => window.dispatchEvent(new CustomEvent("clara-navigate", { detail: { url: "/more" } })))
	await page.waitForURL("**/more")
	await page.getByRole("heading", { name: "More", exact: true }).waitFor()
	assert.equal(await page.title(), "Clara")
	await page.goBack()
	await page.waitForURL("**/settings/runtime")
	await page.getByRole("textbox", { name: "Base URL", exact: true }).waitFor()
	assert.equal(await page.getByRole("textbox", { name: "Base URL", exact: true }).inputValue(), settings.llmBaseUrl)
	await page.getByRole("button", { name: "Test microphone", exact: true }).click()
	await page.getByRole("button", { name: "Stop recording", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Fixture transcription/ })
		.waitFor()
	await page.getByRole("button", { name: "Test output", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Test tone played/ })
		.waitFor()
	await page.getByRole("button", { name: "Stop playback", exact: true }).click()
	voiceOwned = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.getByRole("button", { name: "Stop wake listening", exact: true }).click()
	await page.getByRole("button", { name: "Stop wake listening", exact: true }).waitFor({ state: "hidden" })
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("/fixture/changed")
	loseSave = true
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	loseSave = false
	assert.equal(settings.workspace, "/fixture/changed")
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("Unsent")
	await main.getByRole("button", { name: "Reset", exact: true }).click()
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).inputValue(), "/fixture/changed")
	await section("identity")
	await page.getByRole("textbox", { name: "USER", exact: true }).waitFor()
	await page.getByRole("spinbutton", { name: "Presence messages in context", exact: true }).fill("")
	await page.getByRole("textbox", { name: "New module filename", exact: true }).fill("SOUL-TEST.md")
	await page.getByRole("button", { name: "Add module", exact: true }).click()
	await page.getByRole("textbox", { name: "SOUL", exact: true }).fill("# New module")
	await page.getByRole("combobox", { name: "Add module to Normal chats", exact: true }).selectOption("SOUL-TEST.md")
	await page.getByRole("textbox", { name: "USER", exact: true }).fill("# Edited user")
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(identity.user, "# Edited user")
	assert.equal(settings.presenceContextMessages, 0)
	assert.equal(identity.soulDefinition.modules["SOUL-TEST.md"], "# New module")
	await page.locator("summary").filter({ hasText: "USER history" }).click()
	await page.getByRole("button", { name: "Refresh USER history", exact: true }).click()
	await page.getByRole("button", { name: "Restore USER version 1", exact: true }).waitFor()
	await page.getByRole("textbox", { name: "USER", exact: true }).fill("Discarded after restore confirmation")
	page.once("dialog", (dialog) => dialog.accept())
	loseRestore = true
	await page.getByRole("button", { name: "Restore USER version 1", exact: true }).click()
	await status("Identity version restored")
	assert.equal(identity.user, "# User")
	const restoreCount = writes.filter((item) => item.path === "/api/identity/restore").length
	loseRestore = false
	await page.getByRole("button", { name: "Restore USER version 1", exact: true }).click()
	await status("Identity version restored")
	assert.equal(writes.filter((item) => item.path === "/api/identity/restore").length, restoreCount)

	await section("compaction")
	await page.getByRole("spinbutton", { name: "Recent messages to keep uncompacted", exact: true }).fill("")
	await page.getByRole("combobox", { name: "Subconscious model", exact: true }).fill("unloaded")
	await page.getByRole("textbox", { name: "Compaction prompt", exact: true }).fill("A fixture compaction prompt")
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(settings.chatCompaction.model, "unloaded")
	assert.equal(settings.chatCompaction.recentMessages, 0)
	assert.equal(settings.soulUpdate.enabled, false)
	await section("tools")
	await page.getByRole("button", { name: "Add MCP server", exact: true }).click()
	const server = page.getByRole("dialog", { name: "MCP server", exact: true })
	await server.getByRole("textbox", { name: "MCP server name", exact: true }).fill("local")
	await server.getByRole("textbox", { name: "MCP command", exact: true }).fill("fixture-command")
	await server.getByRole("textbox", { name: "MCP title", exact: true }).fill("x".repeat(121))
	await server
		.getByRole("alert")
		.filter({ hasText: /Title must be at most 120/ })
		.waitFor()
	assert.equal(await server.getByRole("button", { name: "Add server", exact: true }).isDisabled(), true)
	await server.getByRole("textbox", { name: "MCP title", exact: true }).fill("Local server")
	await server.getByRole("button", { name: "Add server", exact: true }).click()
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(settings.mcpServers.length, 2)
	assert.equal(settings.mcpServers[0].headers.Authorization, "fixture-header")
	settings.mcpServers[1].env = { KEEP_FIXTURE: "retained" }
	settings.mcpServers[1].group = "retained-group"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(() => !document.querySelector(".settings-page")._x_dataStack[0].loading)
	await page.locator("summary").filter({ hasText: "fixture-command" }).click()
	await page.getByRole("button", { name: "Edit server local", exact: true }).click()
	await server.getByRole("textbox", { name: "MCP args", exact: true }).fill("one\ntwo words")
	await server.getByRole("button", { name: "Save changes", exact: true }).click()
	await page.locator("summary").filter({ hasText: "example ·" }).click()
	const exposureSwitch = page.getByRole("switch", { name: "mcp__example__lookup exposure", exact: true })
	assert.equal(await exposureSwitch.count(), 1)
	assert.equal(await exposureSwitch.evaluate((el) => el.tagName), "BUTTON")
	assert.deepEqual(
		await exposureSwitch.evaluate((el) => ({
			switches: el.closest("tr").querySelectorAll('[role="switch"]').length,
			access: el.closest("tr").querySelectorAll('input[type="checkbox"]').length,
		})),
		{ switches: 1, access: 4 },
	)
	await exposureSwitch.click()
	await page.getByRole("checkbox", { name: "Chat mcp__example__lookup", exact: true }).uncheck()
	assert.equal(await exposureSwitch.isDisabled(), false)

	await page.locator("summary").filter({ hasText: "Permission defaults" }).click()
	await page.getByRole("combobox", { name: "Chat default", exact: true }).selectOption("deny")
	await page.locator("summary").filter({ hasText: "Tool intent guard" }).click()
	await page.getByRole("textbox", { name: "Pre-turn phrases", exact: true }).fill("I will publish\nI have sent")
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.deepEqual(settings.mcpServers[1].env, { KEEP_FIXTURE: "retained" })
	assert.equal(settings.mcpServers[1].group, "retained-group")
	assert.deepEqual(settings.mcpServers[1].args, ["one", "two words"])
	assert.equal(settings.toolPermissions.profiles.chat.default, "deny")
	assert.equal(settings.toolPermissions.profiles.chat.tools.mcp__example__lookup, "deny")

	assert.equal(settings.toolPermissions.exposure.mcp__example__lookup, "exposed")
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(() => !document.querySelector(".settings-page")._x_dataStack[0].loading)
	assert.equal(await exposureSwitch.getAttribute("aria-checked"), "true")
	assert.equal(await exposureSwitch.isDisabled(), false)
	await page.getByRole("checkbox", { name: "Chat mcp__example__lookup", exact: true }).check()
	assert.equal(await exposureSwitch.isDisabled(), false)
	await exposureSwitch.click()
	await page.getByRole("checkbox", { name: "Chat mcp__example__lookup", exact: true }).uncheck()
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(settings.toolPermissions.profiles.chat.tools.mcp__example__lookup, "deny")
	assert.equal(settings.toolPermissions.exposure.mcp__example__lookup, "discoverable")
	await exposureSwitch.scrollIntoViewIfNeeded()
	await page.setViewportSize({ width: 1440, height: 1000 })
	await exposureSwitch.scrollIntoViewIfNeeded()
	await page.setViewportSize({ width: 390, height: 844 })

	await section("model-templates")
	await page.getByRole("combobox", { name: "Template model", exact: true }).selectOption("fixture")
	await page.getByRole("textbox", { name: "Model chat template", exact: true }).fill("{{ messages }} edited")
	await page.getByRole("checkbox", { name: "Use this template for this model", exact: true }).check()
	loseTemplate = true
	await page.getByRole("button", { name: "Save template", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Override saved/ })
		.waitFor()
	loseTemplate = false
	assert.equal(template.enabled, true)
	await page.getByRole("button", { name: "Validate and preview", exact: true }).click()
	await page.getByRole("textbox", { name: "Rendered model prompt", exact: true }).waitFor()
	const modelSelect = page.getByRole("combobox", { name: "Template model", exact: true })
	await page.getByRole("textbox", { name: "Model chat template", exact: true }).fill("Discard this template edit")
	page.once("dialog", (dialog) => dialog.dismiss())
	await modelSelect.selectOption("fixture-2")
	assert.equal(await modelSelect.inputValue(), "fixture")
	assert.equal(
		await page.getByRole("textbox", { name: "Model chat template", exact: true }).textContent(),
		"Discard this template edit",
	)
	page.once("dialog", (dialog) => dialog.accept())
	await modelSelect.selectOption("fixture-2")
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].document?.model === "fixture-2",
	)
	await modelSelect.selectOption("fixture")
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].document?.model === "fixture",
	)
	assert.equal(
		await page.getByRole("textbox", { name: "Model chat template", exact: true }).textContent(),
		template.template,
	)
	template = { ...template, template: "External template edit", revision: String(Number(template.revision) + 1) }
	await page.getByRole("textbox", { name: "Model chat template", exact: true }).fill("My protected template edit")
	await page.getByRole("button", { name: "Save template", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /Template revision changed/ })
		.waitFor()
	assert.equal(
		await page.getByRole("textbox", { name: "Model chat template", exact: true }).textContent(),
		"My protected template edit",
	)
	await page.reload()
	await page.getByRole("tablist", { name: "Settings sections", exact: true }).waitFor()
	await section("model-templates")
	await modelSelect.selectOption("fixture")
	await page
		.getByRole("textbox", { name: "Model chat template", exact: true })
		.filter({ hasText: "My protected template edit" })
		.waitFor()
	page.once("dialog", (dialog) => dialog.accept())
	await modelSelect.selectOption("fixture-2")
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].document?.model === "fixture-2",
	)
	holdTemplate = true
	await page.evaluate(() => {
		void document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].load()
	})
	await heldTemplate.promise
	await modelSelect.selectOption("fixture")
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].document?.model === "fixture",
	)
	releaseTemplate.resolve()
	await page.waitForFunction(() => !document.querySelector('[x-data="settingsTemplates"]')._x_dataStack[0].loading)
	assert.equal(
		await page.getByRole("textbox", { name: "Model chat template", exact: true }).textContent(),
		template.template,
	)
	await section("sounds")
	await page.getByRole("textbox", { name: "Callable name", exact: true }).waitFor()
	await page.getByRole("textbox", { name: "Sound description", exact: true }).fill("Edited chuckle")
	loseSound = true
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Sound library saved/ })
		.waitFor()
	loseSound = false
	assert.equal(catalog.recordings[0].description, "Edited chuckle")
	failSoundValidation = true
	assert.equal(
		await page.evaluate(async () => {
			const state = document.querySelector('[x-data="settingsSounds"]')._x_dataStack[0]
			state.sequenceSnapshot = ""
			await state.validateSequence()
			return state.sequenceError
		}),
		"",
		"an unavailable advisory check must leave native preview available",
	)
	failSoundValidation = false
	await page.getByRole("button", { name: "Play preview", exact: true }).click()
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsSounds"]')._x_dataStack[0].preview?.steps.length === 1,
	)
	await page.getByRole("button", { name: "Stop preview", exact: true }).click()
	await page.getByRole("combobox", { name: "Sound library section", exact: true }).selectOption("presets")
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	const search = page.getByRole("combobox", { name: "Search sounds and presets", exact: true })
	await search.fill("sigh")
	await search.press("Enter")
	await page.getByRole("button", { name: "Insert 1s pause", exact: true }).click()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Sound library saved/ })
		.waitFor()
	assert.equal(catalog.presets.at(-1).sequence, "sigh pause-1s")
	await page.getByRole("button", { name: "Add random choice", exact: true }).click()
	const choices = page.getByRole("dialog", { name: "Choose one of these sounds", exact: true })
	await choices.getByRole("checkbox", { name: "Alternative chuckle", exact: true }).check()
	await choices.getByRole("checkbox", { name: "Alternative sigh", exact: true }).check()
	await choices.getByRole("button", { name: "Add oneOf", exact: true }).click()
	await search.fill("pause-500ms")
	await search.press("ArrowDown")
	await search.press("Enter")
	await search.press("Backspace")
	await page.getByRole("button", { name: "Edit oneOf at step 3", exact: true }).click()
	await choices.getByRole("button", { name: "Remove alternative sigh", exact: true }).click()
	assert.equal(await choices.getByRole("button", { name: "Update oneOf", exact: true }).isDisabled(), true)
	await choices.getByRole("checkbox", { name: "Alternative sigh", exact: true }).check()
	await choices.getByRole("button", { name: "Update oneOf", exact: true }).click()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Sound library saved/ })
		.waitFor()
	assert.equal(catalog.presets.at(-1).sequence, "sigh pause-1s oneOf(chuckle,sigh)")
	await page.getByRole("combobox", { name: "Playback mode", exact: true }).selectOption("loop")
	const previewStart = previews
	await page.getByRole("button", { name: "Play preset", exact: true }).click()
	await page.waitForFunction(
		() => document.querySelector('[x-data="settingsSounds"]')._x_dataStack[0].preview?.duration > 0,
	)
	await page.waitForTimeout(350)
	assert.ok(previews >= previewStart + 2)
	await page.getByRole("button", { name: "Stop preview", exact: true }).click()
	const stoppedPreviews = previews
	await page.waitForTimeout(200)
	assert.equal(previews, stoppedPreviews)
	holdHost = true
	await page.getByRole("button", { name: "Test on Clara's speakers", exact: true }).click()
	await heldHost.promise
	await page.getByRole("button", { name: "Stop host playback", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Host playback stopped/ })
		.waitFor()
	releaseHost.resolve()
	await page.waitForTimeout(100)
	assert.equal(await page.getByRole("button", { name: "Stop host playback", exact: true }).isVisible(), false)
	assert.equal(
		await page.evaluate(() => document.querySelector('[x-data="settingsSounds"]')._x_dataStack[0].hostLoop),
		false,
	)
	const hostPosts = writes.filter((item) => item.path.includes("/audio/sounds/playback") && item.method === "POST"),
		hostStops = writes.filter((item) => item.path.includes("/audio/sounds/playback") && item.method === "DELETE")
	assert.equal(hostStops.at(-1).path.split("/").at(-1), hostPosts.at(-1).body.playbackId)
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await main
		.getByRole("status")
		.filter({ hasText: /Sound library saved/ })
		.waitFor()

	await section("runtime")
	await page.getByRole("combobox", { name: "Default breathing sound", exact: true }).selectOption("sfx:new-preset")
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(settings.defaultBreathingPreset, "sfx:new-preset")
	await section("automation")
	await page.getByRole("button", { name: "New rule", exact: true }).click()
	const editor = page.getByRole("dialog", { name: "Automation editor", exact: true })
	await editor.getByRole("textbox", { name: "Automation name", exact: true }).fill("Observe fixture")
	await editor.getByRole("combobox", { name: "Authority", exact: true }).selectOption("observation")
	loseRule = true
	await editor.getByRole("button", { name: "Save rule", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	await main
		.getByRole("status")
		.filter({ hasText: /Automation saved/ })
		.waitFor()
	loseRule = false
	assert.equal(rules.length, 1)
	assert.equal(rules[0].action.kind, "record")
	const ruleSection = page.locator('[x-data="settingsAutomations"]')
	await page.getByRole("button", { name: "Edit Observe fixture", exact: true }).click()
	await editor.getByRole("combobox", { name: "Repeat", exact: true }).selectOption("monthly")
	await editor.locator("summary").filter({ hasText: "Advanced recurrence" }).click()
	await editor.getByRole("textbox", { name: "Months", exact: true }).fill("2, 3")
	await editor.getByRole("combobox", { name: "Repeat ends", exact: true }).selectOption("count")
	await editor.getByRole("spinbutton", { name: "Occurrences", exact: true }).fill("4")
	await editor.getByRole("button", { name: "Save rule", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	await ruleSection
		.getByRole("status")
		.filter({ hasText: /Automation saved/ })
		.waitFor()
	assert.deepEqual(rules[0].trigger.recurrence.byMonth, ["2", "3"])
	assert.equal(rules[0].trigger.recurrence.count, 4)
	loseRuleMutation = true
	await page.getByRole("checkbox", { name: "Disable Observe fixture", exact: true }).uncheck()
	await page.getByRole("checkbox", { name: "Enable Observe fixture", exact: true }).waitFor()
	assert.equal(rules[0].enabled, false)
	await page.getByRole("button", { name: "Archive Observe fixture", exact: true }).click()
	await page.getByRole("button", { name: "Edit Observe fixture", exact: true }).waitFor({ state: "hidden" })
	await page.getByRole("combobox", { name: "Automation archive filter", exact: true }).selectOption("archived")
	await page.getByRole("button", { name: "Restore Observe fixture", exact: true }).click()
	await page.getByRole("button", { name: "Edit Observe fixture", exact: true }).waitFor({ state: "hidden" })
	await page.getByRole("combobox", { name: "Automation archive filter", exact: true }).selectOption("active")
	await page.getByRole("button", { name: "Edit Observe fixture", exact: true }).waitFor()
	loseRuleMutation = false
	runHistory[rules[0].id] = [
		{
			id: "run-approve",
			created_at: Date.now(),
			status: "pending_confirmation",
			result: { preview: { kind: "notify", title: "Fixture", body: "Reviewable notification" } },
		},
		{ id: "run-deny", created_at: Date.now(), status: "prepared", result: null },
		{ id: "run-cancel", created_at: Date.now(), status: "pending_execution", result: null },
	]
	await page.getByRole("button", { name: "Run history for Observe fixture", exact: true }).click()
	loseDecision = true
	await ruleSection.getByRole("button", { name: "Approve", exact: true }).first().click()
	await ruleSection
		.getByRole("status")
		.filter({ hasText: /Automation approved/ })
		.waitFor()
	await ruleSection.getByRole("button", { name: "Deny", exact: true }).click()
	await ruleSection
		.getByRole("status")
		.filter({ hasText: /Automation denied/ })
		.waitFor()
	loseDecision = false
	failDecision = true
	await ruleSection.getByRole("button", { name: "Cancel", exact: true }).click()
	await ruleSection
		.getByRole("alert")
		.filter({ hasText: /Decision outcome was not confirmed/ })
		.waitFor()
	failDecision = false
	page.once("dialog", (dialog) => dialog.accept())
	await ruleSection.getByRole("button", { name: "Retry unconfirmed decision", exact: true }).click()
	await ruleSection
		.getByRole("status")
		.filter({ hasText: /Automation cancelled/ })
		.waitFor()
	assert.deepEqual(
		runHistory[rules[0].id].map((item) => item.status),
		["executed", "denied", "cancelled"],
	)

	await section("memory")
	await page.getByRole("button", { name: "Edit memory settings", exact: true }).click()
	const memory = page.getByRole("dialog", { name: "Memory settings", exact: true })
	assert.equal(await memory.getByRole("spinbutton", { name: "Memories per user message", exact: true }).count(), 0)
	await memory.getByRole("checkbox", { name: "Recall relevant memories automatically", exact: true }).uncheck()
	await memory.getByRole("textbox", { name: "Songya service URL", exact: true }).fill("http://songya.test:8664")
	await memory.getByRole("button", { name: "Save memory settings", exact: true }).click()
	await memory
		.getByRole("status")
		.filter({ hasText: /Memory settings saved/ })
		.waitFor()
	assert.deepEqual(settings.memoryContext, { enabled: false })
	assert.equal(settings.songyaBaseUrl, "http://songya.test:8664")
	assert.equal(Object.hasOwn(writes.at(-1).body, "memoryStore"), false)
	assert.equal(settings.soulUpdate.enabled, false)
	await memory.screenshot({ path: "/tmp/clara-native-settings-memory-phone.png" })
	await memory.getByRole("button", { name: "Close memory settings", exact: true }).click()
	await section("raw")
	await page.getByLabel("Effective settings", { exact: true }).waitFor()
	for (const width of [320, 390, 2048]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		assert.ok(
			Math.abs((await main.boundingBox()).width - (await page.locator("#clara-page").boundingBox()).width) < 1,
		)
		assert.equal(
			await page
				.getByRole("tablist", { name: "Settings sections", exact: true })
				.getByRole("tab")
				.evaluateAll((tabs) =>
					tabs.every((tab) => {
						const box = tab.getBoundingClientRect()
						return box.left >= 0 && box.right <= innerWidth && box.height >= 44
					}),
				),
			true,
		)
	}
	await section("runtime")
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("/fixture/retry")
	failWrite = true
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /Settings write unavailable/ })
		.waitFor()
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).inputValue(), "/fixture/retry")
	const stored = await page.evaluate(() => sessionStorage.getItem("clara-ui-settings:user-1"))
	assert.ok(stored && !stored.includes("fixture-key") && !stored.includes("fixture-header"))
	failWrite = false
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await status("Saved")
	assert.equal(preferences["user-1"].workspace, "/fixture/retry")
	failSettings = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main
		.getByRole("alert")
		.filter({ hasText: /Settings unavailable/ })
		.waitFor()
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).inputValue(), "/fixture/retry")
	failSettings = false
	await main.getByRole("button", { name: "Retry settings", exact: true }).click()
	await page.waitForFunction(() => !document.querySelector(".settings-page")._x_dataStack[0].loading)
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("Rejected across profiles")
	const beforeSwitch = writes.length
	switchOnWrite = true
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".settings-page")?._x_dataStack?.[0]?.profile === "user-2")
	await page.getByRole("textbox", { name: "Workspace", exact: true }).waitFor()
	assert.equal(writes.length, beforeSwitch)
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).inputValue(), "/fixture/user-2")
	profile = "user-1"
	await page.reload()
	await page.getByRole("textbox", { name: "Workspace", exact: true }).waitFor()
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("Accepted before profile switch")
	switchAfterWrite = true
	await main.getByRole("button", { name: "Save", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".settings-page")?._x_dataStack?.[0]?.profile === "user-2")
	await page.getByRole("textbox", { name: "Workspace", exact: true }).waitFor()
	assert.equal(preferences["user-1"].workspace, "Accepted before profile switch")
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).inputValue(), "/fixture/user-2")
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("Sign in to view settings.", { exact: true }).waitFor()
	assert.equal(await page.getByRole("textbox", { name: "Workspace", exact: true }).count(), 0)
	profile = "user-1"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await page.getByRole("textbox", { name: "Workspace", exact: true }).waitFor()
	await page.waitForFunction(() => !document.querySelector(".settings-page")._x_dataStack[0].loading)
	assert.equal(await main.getByRole("button", { name: "Save", exact: true }).isDisabled(), true)
	await page.screenshot({ path: "/tmp/clara-native-settings-desktop.png" })
	const damaged = {
		"clara-ui-settings:user-1": JSON.stringify({
			draft: { user: "", soulDefinition: { modules: {}, compositions: { chat: 3 } } },
			baseline: {},
		}),
		"clara-ui-model-template:user-1:fixture": JSON.stringify({
			template: "kept",
			enabled: false,
			request: "{}",
			document: { model: "fixture", revision: "1" },
		}),
		"clara-ui-sound-library:user-1": JSON.stringify({
			draft: { revision: "1", recordings: [null], presets: [] },
			source: { revision: "1", recordings: [], presets: [] },
		}),
		"clara-ui-settings-rules:user-1": JSON.stringify({
			editor: { name: "Broken", trigger: { kind: "time", at: null }, action: { kind: "record" } },
			snapshot: "{",
		}),
	}
	await page.evaluate((values) => {
		for (const [key, value] of Object.entries(values)) sessionStorage.setItem(key, value)
	}, damaged)
	await page.addInitScript(() => {
		window.originalSettingsSetItem = Storage.prototype.setItem
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(":recovery:")) throw Error("Fixture quota")
			return window.originalSettingsSetItem.call(this, key, value)
		}
	})
	await page.reload()
	await page.getByRole("textbox", { name: "Workspace", exact: true }).waitFor()
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved settings draft could not be read/ })
		.waitFor()
	await page.getByRole("textbox", { name: "Workspace", exact: true }).fill("Healthy edit beside damaged journal")
	await main.getByRole("button", { name: "Reset", exact: true }).click()
	await section("sounds")
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved sound library draft could not be read/ })
		.waitFor()
	await page.getByRole("textbox", { name: "Sound description", exact: true }).fill("Healthy sound editor")
	await section("model-templates")
	await page.getByRole("combobox", { name: "Template model", exact: true }).selectOption("fixture")
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved template draft could not be read/ })
		.waitFor()
	await page.getByRole("textbox", { name: "Model chat template", exact: true }).fill("Healthy template editor")
	await section("automation")
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved automation progress could not be read/ })
		.waitFor()
	assert.equal(await page.getByRole("button", { name: "New rule", exact: true }).isEnabled(), true)
	for (const [key, value] of Object.entries(damaged))
		assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), key), value)
	await page.evaluate((values) => {
		Storage.prototype.setItem = window.originalSettingsSetItem
		for (const key of values) sessionStorage.removeItem(key)
	}, Object.keys(damaged))
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native Settings nine-section workflows, real Go payload validation, audio capture/preview/repeat/host-stop, versioned identity/recurrence/rule decisions, lost replies, account boundaries, damaged journals/quota, and responsive layouts.",
	)
} finally {
	await fixture.close()
}
