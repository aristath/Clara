/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createServer } from "vite"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port, directory } = fixture,
	root = resolve(import.meta.dirname, "../../.."),
	vite = await createServer({ root, server: { middlewareMode: true }, appType: "custom" })
try {
	const { MarkdownMemoryStore } = await vite.ssrLoadModule("/src/lib/server/memory/markdown.ts"),
		{ MarkdownMemoryEngine } = await vite.ssrLoadModule("/src/lib/server/memory/markdown-engine.ts"),
		{ runWithUserContext } = await vite.ssrLoadModule("/src/lib/server/core/users.ts")
	const settings = {
			llmBaseUrl: "http://unused.invalid",
			llmApiKey: "",
			defaultModel: "fixture",
			contextSize: 8192,
			mcpServers: [],
			memoryStore: { embeddingModel: "fixture", embeddingDims: 384 },
		},
		stores = new Map()
	for (const profile of ["user-1", "user-2"]) {
		const collection = join(directory, profile)
		await mkdir(collection)
		const store = new MarkdownMemoryStore(settings)
		Object.defineProperty(store, "engine", { value: new MarkdownMemoryEngine(collection) })
		assert.equal(store.engine.root, collection)
		stores.set(profile, store)
	}
	const otherRoot = join(directory, "user-1-other")
	await mkdir(otherRoot)
	const otherStore = new MarkdownMemoryStore(settings)
	Object.defineProperty(otherStore, "engine", { value: new MarkdownMemoryEngine(otherRoot) })
	const userStore = stores.get("user-1"),
		seed = []
	await runWithUserContext("user-1", async () => {
		for (let i = 0; i < 28; i++)
			seed.push(
				await userStore.store({
					content: "Memory body " + i,
					title: i === 0 ? undefined : "Memory " + i,
					tags: ["tag,with,commas"],
					metadata: {
						memory_type: "history",
						people: ["John"],
						topics: ["testing"],
						event_time: { date: "2008" },
						unknown: { nested: false },
					},
				}),
			)
	})
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = [],
		lists = [],
		trials = []
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	let profile = "user-1",
		failList = false,
		failGet = false,
		failSave = false,
		loseSave = false,
		loseCreate = false,
		loseDelete = false,
		failRecall = false,
		failSettings = false,
		loseSettings = false,
		switchOnWrite = false,
		switchCollectionOnWrite = false,
		otherCollection = false,
		failConfiguration = false,
		recallStatus = "ready",
		holdGet = null,
		heldGet = Promise.withResolvers(),
		releaseGet = Promise.withResolvers()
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
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		if (method !== "GET" && switchCollectionOnWrite) {
			otherCollection = true
			switchCollectionOnWrite = false
		}
		const activeStore = otherCollection && profile === "user-1" ? otherStore : stores.get(profile)
		const expected = request.headers()["x-clara-expected-user"]
		if (expected && expected !== profile)
			return json({ message: "Profile changed. Refresh memories before continuing." }, 409)
		const expectedCollection = request.headers()["x-clara-memory-collection"]
		if (
			expectedCollection &&
			path.startsWith("/api/memory") &&
			!path.endsWith("/configuration") &&
			expectedCollection !== encodeURIComponent(activeStore?.engine.root)
		)
			return json({ message: "Memory collection changed. Reload memories before continuing." }, 409)

		if (method !== "GET")
			writes.push({
				path,
				method,
				body: request.headers()["content-type"]?.includes("application/json") ? request.postDataJSON() : null,
			})
		if (path === "/api/settings") return json(settings)
		if (path === "/api/settings/device") {
			if (failSettings) return json({ message: "Settings unavailable" }, 503)
			Object.assign(settings, request.postDataJSON())
			return loseSettings ? json({ message: "Settings reply interrupted" }, 503) : json({ ok: true })
		}
		if (path === "/api/memory/configuration")
			return failConfiguration
				? json({ message: "Configuration unavailable" }, 503)
				: json({
						collections: { normal: activeStore?.engine.root ?? join(directory, "signed-out") },
						defaults: {
							scope: "clara",
							collection: "memories",
							embedding: {
								model: "default-embedding",
								dimensions: 768,
								baseUrl: "http://unused.invalid/v1",
							},
						},
						revisionPrompt: "Default revision",
						reviewPrompt: "Default review",
						organizationPrompt: "Default organization",
					})
		if (!path.startsWith("/api/memory")) return json([])
		const store = activeStore
		if (!store) return json({ message: "Sign in" }, 401)
		try {
			return await runWithUserContext(profile, async () => {
				if (path === "/api/memory/stats") return json(await store.stats())
				if (path === "/api/memory/recall-preview") {
					const body = request.postDataJSON()
					trials.push(body)
					if (failRecall) return json({ message: "Recall unavailable" }, 503)
					const items = (await store.list({ limit: 5 })).items
					return json({
						text: body.text,
						role: body.role,
						status: recallStatus,
						enabled: recallStatus !== "disabled",
						limit: 3,
						minScore: 0.5,
						timeoutMs: 1800,
						elapsedMs: 42,
						candidates: items.map((item, index) => ({
							id: item.id,
							content: item.content,
							title: item.title,
							score: index === 4 ? null : 0.9 - index * 0.2,
							reason: ["included", "below_threshold", "duplicate", "outside_limit", "no_score"][index],
						})),
					})
				}
				if (path === "/api/memory/memories") {
					if (method === "GET") {
						lists.push(Object.fromEntries(url.searchParams))
						if (failList) return json({ message: "Memories unavailable" }, 503)
						const filters = {}
						for (const [key, value] of url.searchParams)
							if (!["q", "offset", "limit"].includes(key))
								filters[key === "tag" ? "tags" : key] =
									key === "tag" ? url.searchParams.getAll(key) : value
						return json(
							await store.list({
								query: url.searchParams.get("q"),
								filters,
								offset: Number(url.searchParams.get("offset")),
								limit: Number(url.searchParams.get("limit")) || 25,
							}),
						)
					}
					const { requestId, ...input } = request.postDataJSON(),
						created = await store.store({ ...input, operationId: "ui:" + requestId })
					return loseCreate ? json({ message: "Create reply interrupted" }, 503) : json(created, 201)
				}
				const id = decodeURIComponent(path.split("/").at(-1))
				if (method === "GET") {
					if (failGet) return json({ message: "Memory unavailable" }, 503)
					const record = await store.get(id)
					if (holdGet === id) {
						holdGet = null
						heldGet.resolve()
						await releaseGet.promise
					}
					return record ? json(record) : json({ message: "Memory not found" }, 404)
				}
				if (method === "PATCH") {
					if (failSave) return json({ message: "Save unavailable" }, 503)
					const updated = await store.update(id, { ...request.postDataJSON(), replaceMetadata: true })
					return loseSave ? json({ message: "Save reply interrupted" }, 503) : json(updated)
				}
				if (method === "DELETE") {
					await store.delete(id)
					return loseDelete ? json({ message: "Delete reply interrupted" }, 503) : json({ ok: true })
				}
				return json({ message: "Unknown request" }, 404)
			})
		} catch (error) {
			return json({ message: error.message }, error.code === "conflict" ? 409 : 500)
		}
	})
	await page.goto(`http://127.0.0.1:${port}/memory`)
	const main = page.locator(".memory-page"),
		browse = page.getByRole("region", { name: "Browse memories", exact: true }),
		editor = page.getByRole("dialog", { name: "Memory editor", exact: true }),
		config = page.getByRole("dialog", { name: "Memory settings", exact: true })
	const option = async (name) => {
		await page.getByRole("button", { name: "Memory options", exact: true }).click()
		await page
			.getByRole("dialog", { name: "Memory options", exact: true })
			.getByRole("button", { name, exact: true })
			.click()
	}
	const readyEditor = async () => {
		await editor.getByRole("textbox", { name: "Memory", exact: true }).waitFor()
		await page.waitForFunction(
			() => !document.querySelector('.memory-editor-dialog [aria-label="Memory"]').matches(":disabled"),
		)
	}
	const selectRow = async (index = 0) => {
		await browse.locator(".memory-row").nth(index).click()
		await readyEditor()
	}
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	const memoryLink = page.getByRole("link", { name: "Memory", exact: true })
	await memoryLink.waitFor()
	assert.equal(await memoryLink.getAttribute("aria-current"), "page")
	await Promise.all([page.waitForEvent("domcontentloaded"), memoryLink.click()])
	await browse.locator(".memory-row").first().waitFor()
	assert.equal(lists[0].limit, "25")
	assert.equal(await browse.locator(".memory-row").count(), 25)
	await browse
		.getByRole("navigation", { name: "Memory pages, top", exact: true })
		.getByRole("button", { name: "Next", exact: true })
		.click()
	await page.waitForFunction(() => document.querySelectorAll(".memory-list .memory-row").length === 3)
	await browse
		.getByRole("navigation", { name: "Memory pages, bottom", exact: true })
		.getByRole("button", { name: "Previous", exact: true })
		.click()
	await page.waitForFunction(() => document.querySelectorAll(".memory-list .memory-row").length === 25)
	await browse.getByRole("searchbox", { name: "Search memories", exact: true }).fill("not present")
	await browse.getByRole("button", { name: "Search", exact: true }).click()
	await browse.getByRole("heading", { name: "No memories match", exact: true }).waitFor()
	await browse.getByRole("button", { name: "Clear search and filters", exact: true }).click()
	await browse.locator(".memory-row").first().waitFor()
	await browse.getByRole("button", { name: "Filters", exact: true }).click()
	const filters = page.getByRole("dialog", { name: "Filter memories", exact: true })
	await filters.getByRole("textbox", { name: "Category", exact: true }).fill("history")
	await filters.getByRole("button", { name: "Apply filters", exact: true }).click()
	await browse.getByRole("button", { name: "Filters (1 active)", exact: true }).waitFor()
	await selectRow()
	const opened = await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue()
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("Retained edit")
	await editor.getByRole("button", { name: "Next memory", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Discard changes?", exact: true })
		.getByRole("button", { name: "Keep editing", exact: true })
		.click()
	assert.equal(await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(), "Retained edit")
	failSave = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("alert")
		.filter({ hasText: /^Save unavailable$/ })
		.waitFor()
	failSave = false
	loseSave = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	loseSave = false
	assert.equal(
		(
			await userStore.get(
				writes
					.filter((row) => row.method === "PATCH")
					.at(-1)
					.path.split("/")
					.at(-1),
			)
		).content,
		"Retained edit",
	)
	const editedId = writes
		.filter((row) => row.method === "PATCH")
		.at(-1)
		.path.split("/")
		.at(-1)
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("My stale correction")
	const beforeConflict = await userStore.get(editedId)
	await userStore.update(editedId, { content: "A concurrent correction", expectedHash: beforeConflict.hash })
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.getByRole("heading", { name: "Your draft is kept", exact: true }).waitFor()
	assert.equal(await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(), "My stale correction")
	page.once("dialog", (dialog) => dialog.accept())
	await editor.getByRole("button", { name: "Replace draft with latest", exact: true }).click()
	await page.waitForFunction(
		() => document.querySelector('.memory-editor-dialog [aria-label="Memory"]').value === "A concurrent correction",
	)
	await editor.getByText("Title and labels", { exact: true }).click()
	await editor.getByRole("textbox", { name: "Title (optional)", exact: true }).fill("")
	await editor.getByRole("textbox", { name: "Category labels", exact: true }).fill("history\nlesson")
	await editor.getByRole("textbox", { name: "Tags", exact: true }).fill("tag,with,commas\nnew tag")
	await editor.getByText("Metadata", { exact: true }).click()
	const metadata = editor.getByRole("textbox", { name: "Memory metadata JSON", exact: true })
	await metadata.fill('{"event_time":{"date":"2008"},"unknown":{"nested":false},"count":0}')
	await editor.getByRole("textbox", { name: "Memory", exact: true }).press("Control+Enter")
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	const afterLabels = await userStore.get(editedId)
	assert.equal(afterLabels.title ?? "", "")
	assert.deepEqual(afterLabels.tags, ["tag,with,commas", "new tag"])
	assert.deepEqual(afterLabels.metadata.event_time, { date: "2008" })
	assert.equal(afterLabels.metadata.unknown.nested, false)
	await editor.getByText("Record details", { exact: true }).click()
	await editor.getByText(editedId, { exact: true }).waitFor()
	await editor.getByRole("button", { name: "Save and next", exact: true }).click()
	await page.waitForFunction(
		() => document.querySelector('.memory-editor-dialog [aria-label="Memory"]').value !== "A concurrent correction",
	)
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()
	await option("New memory")
	await readyEditor()

	await editor.getByRole("button", { name: "Next memory", exact: true }).waitFor({ state: "hidden" })
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("A new durable memory")
	loseCreate = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("alert")
		.filter({ hasText: /^Create reply interrupted$/ })
		.waitFor()
	const createId = writes.at(-1).body.requestId
	await page.reload()
	await option("New memory")
	await readyEditor()
	assert.equal(
		await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(),
		"A new durable memory",
	)
	loseCreate = false
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("A newer draft kept separately")
	const beforeDifferentCreate = writes.length
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("alert")
		.filter({ hasText: /An earlier create was not confirmed/ })
		.waitFor()
	assert.equal(writes.length, beforeDifferentCreate)
	await editor.getByRole("button", { name: "Retry original create", exact: true }).click()
	await editor.getByText("Original memory created; newer edits are still unsaved.", { exact: true }).waitFor()
	assert.equal(writes.at(-1).body.requestId, createId)
	assert.equal(
		await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(),
		"A newer draft kept separately",
	)
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	assert.notEqual(writes.at(-1).body.requestId, createId)
	assert.equal(
		(await userStore.list({ limit: 100 })).items.filter((item) => item.content === "A new durable memory").length,
		1,
	)
	await option("Test recall")
	const recall = page.getByRole("region", { name: "Test memory recall", exact: true })
	await recall.getByRole("textbox", { name: "Message to test", exact: true }).fill(" Test message ")
	await recall.getByRole("button", { name: "Test recall", exact: true }).click()
	await recall.getByText("1 memory would be recalled", { exact: true }).waitFor()
	assert.equal(trials.at(-1).text, "Test message")
	await recall.getByText("Would be recalled", { exact: true }).waitFor()
	await recall.locator(".memory-summary").getByText("Below threshold", { exact: true }).waitFor()
	await recall.locator(".memory-row").first().click()
	await readyEditor()
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("Edited from trial")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()
	assert.equal(
		await recall.getByRole("textbox", { name: "Message to test", exact: true }).inputValue(),
		" Test message ",
	)
	await recall.getByRole("textbox", { name: "Message to test", exact: true }).fill("Changed message")
	await recall.getByText("Message changed. Test again to update the matches.", { exact: true }).waitFor()
	await recall.getByRole("combobox", { name: "Message author", exact: true }).selectOption("assistant")
	failRecall = true
	await recall.getByRole("button", { name: "Test recall", exact: true }).click()
	await recall.getByText("Recall unavailable", { exact: true }).waitFor()
	failRecall = false
	await recall.getByRole("button", { name: "Retry recall", exact: true }).click()
	await recall.getByText("Recall unavailable", { exact: true }).waitFor({ state: "hidden" })
	assert.equal(trials.at(-1).role, "assistant")
	for (const [status, label] of [
		["disabled", "Automatic recall is off for this message type"],
		["continuation", "Continuation messages don’t trigger recall"],
		["no_text", "No visible message text to test"],
	]) {
		recallStatus = status
		await recall.getByRole("button", { name: "Test recall", exact: true }).click()
		await recall.getByText(label, { exact: true }).waitFor()
	}
	recallStatus = "ready"
	await recall.getByRole("button", { name: "Test recall", exact: true }).click()
	await recall.getByText("1 memory would be recalled", { exact: true }).waitFor()
	await option("Memory settings")
	await config.getByRole("textbox", { name: "Embedding model", exact: true }).waitFor()
	await config.getByRole("textbox", { name: "Embedding model", exact: true }).fill("new-embedding")
	await config.getByRole("spinbutton", { name: "Memories per user message", exact: true }).fill("0")
	loseSettings = true
	await config.getByRole("button", { name: "Save memory settings", exact: true }).click()
	await config.getByText("Memory settings recovered from the saved configuration.", { exact: true }).waitFor()
	loseSettings = false
	assert.equal(settings.memoryStore.embeddingModel, "new-embedding")
	assert.equal(settings.memoryContext.user.limit, 0)
	assert.equal(settings.defaultModel, "fixture")
	await config.getByRole("button", { name: "Close memory settings", exact: true }).click()
	await option("Browse memories")
	failList = true
	await option("Refresh memories")
	await browse.getByText("Memories unavailable", { exact: true }).waitFor()
	assert.ok((await browse.locator(".memory-row").count()) > 0)
	failList = false
	await browse.getByRole("button", { name: "Retry memories", exact: true }).click()
	await browse.getByText("Memories unavailable", { exact: true }).waitFor({ state: "hidden" })
	// Read retry, failed/lost deletion and retained drafts across reload.
	failGet = true
	await browse.locator(".memory-row").first().click()
	await editor
		.getByRole("alert")
		.filter({ hasText: /^Memory unavailable$/ })
		.waitFor()
	failGet = false
	await editor.getByRole("button", { name: "Retry memory", exact: true }).click()
	await readyEditor()
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("Reloaded local draft")
	await page.reload()
	await selectRow()
	assert.equal(
		await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(),
		"Reloaded local draft",
	)
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	const beforeDelete = (await userStore.stats()).totalMemories
	loseDelete = true
	await editor.getByRole("button", { name: "Delete memory", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Delete memory?", exact: true })
		.getByRole("button", { name: "Delete memory", exact: true })
		.click()
	await page.waitForFunction(() => !document.querySelector(".memory-page")._x_dataStack[0].busy)
	loseDelete = false
	assert.equal((await userStore.stats()).totalMemories, beforeDelete - 1)
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()

	// Keep inherited prompts absent, preserve unrelated fresh configuration and keep secrets out of journals.
	await option("Memory settings")
	await config.getByRole("textbox", { name: "Revision prompt", exact: true }).waitFor()
	settings.memoryStore.embeddingModel = "changed-on-focus"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.waitForFunction(
		() =>
			document.querySelector('.memory-settings-dialog [aria-label="Embedding model"]').value ===
			"changed-on-focus",
	)
	await config.getByRole("textbox", { name: "Embedding model", exact: true }).fill("My unsaved model")
	settings.memoryStore.embeddingModel = "newer-server-model"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	assert.equal(
		await config.getByRole("textbox", { name: "Embedding model", exact: true }).inputValue(),
		"My unsaved model",
	)

	await config.getByRole("textbox", { name: "Revision prompt", exact: true }).fill("Custom revision")
	await config.getByRole("textbox", { name: "Embedding API key", exact: true }).fill("fixture-secret-value")
	await config.getByRole("button", { name: "Show embedding API key", exact: true }).click()
	assert.equal(
		await config.getByRole("textbox", { name: "Embedding API key", exact: true }).getAttribute("type"),
		"text",
	)
	await config.getByRole("button", { name: "Close memory settings", exact: true }).click()
	assert.equal(
		await page.evaluate(() => Object.values(sessionStorage).join(" ").includes("fixture-secret-value")),
		false,
	)
	await option("Memory settings")
	await config.getByRole("textbox", { name: "Revision prompt", exact: true }).waitFor()
	assert.equal(
		await config.getByRole("textbox", { name: "Embedding API key", exact: true }).inputValue(),
		"fixture-secret-value",
	)
	settings.defaultModel = "changed-elsewhere"
	failSettings = true
	await config.getByRole("button", { name: "Save memory settings", exact: true }).click()
	await config
		.getByRole("alert")
		.filter({ hasText: /^Settings unavailable$/ })
		.waitFor()
	assert.equal(
		await config.getByRole("textbox", { name: "Revision prompt", exact: true }).inputValue(),
		"Custom revision",
	)
	failSettings = false
	await config.getByRole("button", { name: "Save memory settings", exact: true }).click()
	await config.getByText("Memory settings saved.", { exact: true }).waitFor()
	assert.equal(settings.defaultModel, "changed-elsewhere")
	assert.equal(settings.memoryStore.revisionPrompt, "Custom revision")
	await config.getByRole("button", { name: "Use default revision prompt", exact: true }).click()
	await config.getByRole("button", { name: "Save memory settings", exact: true }).click()
	await page.waitForFunction(
		() =>
			document.querySelector('.memory-settings-dialog [aria-label="Revision prompt"]').value ===
			"Default revision",
	)
	await page.waitForFunction(() => {
		const state = document.querySelector('[x-data="memorySettings"]')._x_dataStack[0]
		return !state.busy && !state.dirty
	})
	assert.equal(settings.memoryStore.revisionPrompt, undefined)
	await config.getByRole("button", { name: "Close memory settings", exact: true }).click()

	failConfiguration = true
	await option("Refresh memories")
	await main.getByText(/Could not confirm the memory collection/).waitFor()
	assert.ok((await browse.locator(".memory-row").count()) > 0)
	failConfiguration = false
	await main.getByRole("button", { name: "Retry memory collection", exact: true }).click()
	await main.getByText(/Could not confirm the memory collection/).waitFor({ state: "hidden" })
	// A background editor response from before a save cannot replace the accepted edit.
	await selectRow()
	const heldId = await main.evaluate((node) => node._x_dataStack[0].id)
	holdGet = heldId
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await heldGet.promise
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("Saved during a held read")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	releaseGet.resolve()
	await page.waitForFunction(() => !document.querySelector(".memory-page")._x_dataStack[0].editorLoading)
	assert.equal(
		await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(),
		"Saved during a held read",
	)
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("A second reviewed edit")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor
		.getByRole("status")
		.filter({ hasText: /^Saved$/ })
		.waitFor()
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()

	// Damaged drafts survive quota failures while healthy records and local work remain usable.
	const draftKey = "clara-ui-memory-draft:user-1:" + userStore.engine.root + ":" + heldId
	await page.evaluate((key) => {
		sessionStorage.setItem(key, "damaged memory draft")
		window.originalMemorySet = Storage.prototype.setItem
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(":recovery:")) throw Error("Quota")
			return window.originalMemorySet.call(this, key, value)
		}
	}, draftKey)
	await selectRow()
	await editor
		.getByRole("alert")
		.filter({ hasText: /Saved draft could not be fully read/ })
		.waitFor()
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("An in-memory edit during quota failure")
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()
	await page
		.getByRole("dialog", { name: "Discard changes?", exact: true })
		.getByRole("button", { name: "Discard changes", exact: true })
		.click()
	assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), draftKey), "damaged memory draft")
	await page.evaluate((key) => {
		Storage.prototype.setItem = window.originalMemorySet
		sessionStorage.removeItem(key)
	}, draftKey)
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
	}
	await page.screenshot({ path: "/tmp/clara-native-memory-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(
		() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
	)
	await page.screenshot({ path: "/tmp/clara-native-memory-phone.png" })
	await selectRow()
	await editor.getByText("Metadata", { exact: true }).click()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		const geometry = await editor.evaluate((dialog) => ({
			right: dialog.getBoundingClientRect().right,
			width: dialog.clientWidth,
			scroll: dialog.scrollWidth,
			footer: dialog.querySelector("footer").getBoundingClientRect().bottom,
		}))
		assert.ok(geometry.right <= width + 1 && geometry.scroll <= geometry.width + 1 && geometry.footer <= 845)
	}
	assert.ok((await editor.getByRole("button", { name: "Next memory", exact: true }).boundingBox()).width >= 44)
	await page.screenshot({ path: "/tmp/clara-native-memory-editor-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(
		() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
	)
	await page.screenshot({ path: "/tmp/clara-native-memory-editor-phone.png" })
	await editor.getByRole("button", { name: "Close memory editor", exact: true }).click()
	await option("Memory settings")
	await config.getByRole("textbox", { name: "Embedding model", exact: true }).waitFor()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		const geometry = await config.evaluate((dialog) => ({
			right: dialog.getBoundingClientRect().right,
			width: dialog.clientWidth,
			scroll: dialog.scrollWidth,
			footer: dialog.querySelector("footer").getBoundingClientRect().bottom,
		}))
		assert.ok(geometry.right <= width + 1 && geometry.scroll <= geometry.width + 1 && geometry.footer <= 845)
	}
	assert.ok((await config.getByRole("textbox", { name: "Memory scope", exact: true }).boundingBox()).height >= 44)
	await page.screenshot({ path: "/tmp/clara-native-memory-settings-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.evaluate(
		() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
	)
	await page.screenshot({ path: "/tmp/clara-native-memory-settings-phone.png" })
	await config.getByRole("button", { name: "Close memory settings", exact: true }).click()

	// An unconfirmed create stays in its original collection when the server's target changes.
	await option("New memory")
	await readyEditor()
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("Draft for the first collection")
	const beforeCollection = writes.length
	switchCollectionOnWrite = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	await page.waitForFunction(() =>
		document.querySelector(".memory-page")._x_dataStack[0].collection?.endsWith("user-1-other"),
	)
	assert.equal(writes.length, beforeCollection)
	assert.equal((await otherStore.stats()).totalMemories, 0)
	await option("New memory")
	await readyEditor()
	assert.equal(await editor.getByRole("textbox", { name: "Memory", exact: true }).inputValue(), "")
	await editor.getByRole("textbox", { name: "Memory", exact: true }).fill("A different profile must not receive this")
	switchOnWrite = true
	const beforeProfile = writes.length
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await editor.waitFor({ state: "hidden" })
	await page.waitForFunction(() => document.querySelector(".memory-page")._x_dataStack[0].profile === "user-2")
	assert.equal(writes.length, beforeProfile)
	assert.equal((await stores.get("user-2").stats()).totalMemories, 0)
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("Sign in to view memories.", { exact: true }).waitFor()
	assert.equal(await browse.locator(".memory-row").count(), 0)
	profile = "user-1"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await page.waitForFunction(() => document.querySelector(".memory-page")?._x_dataStack?.[0]?.profile === "user-1")
	await main.getByText("Sign in to view memories.", { exact: true }).waitFor({ state: "hidden" })
	assert.deepEqual(errors, [])
	assert.ok(opened)
	console.log(
		"PASS: real Go-backed native memory browse/filter/paging; metadata/version conflicts/held reads; lost create/save/delete recovery and retained newer drafts; recall states; memory settings/defaults/secret recovery; corrupt drafts/quota; profile/collection guards; phone/desktop layouts.",
	)
} finally {
	await vite.close()
	await fixture.close()
}
