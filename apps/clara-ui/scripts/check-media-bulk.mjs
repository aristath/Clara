/* global window,document,innerWidth */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture()
try {
	const page = await fixture.browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		deletes = [],
		assets = new Map(),
		failures = new Set(),
		lost = new Set(),
		metaFailures = new Set()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	let profile = "user-1",
		heldList = null,
		heldDelete = null,
		heldMeta = null,
		switchAt = ""
	const make = (id, extra = {}) => ({
		id,
		filename: `File ${String(id.slice(1)).padStart(2, "0")}.txt`,
		mimeType: "text/plain",
		url: "/api/assets/" + id,
		source: "upload",
		sizeBytes: 12,
		createdAt: 1700000000000,
		people: [],
		tags: [],
		...extra,
	})
	for (let i = 1; i <= 50; i++) assets.set("m" + i, make("m" + i))
	assets.set(
		"m1",
		make("m1", {
			filename: "Landscape.png",
			mimeType: "image/png",
			adapters: [{ id: "paint", name: "Painter", strength: 0.8 }],
		}),
	)
	assets.set("m2", make("m2", { filename: "Plain.png", mimeType: "image/png", adapters: [] }))
	assets.set("m3", make("m3", { filename: "Legacy.png", mimeType: "image/png", adapters: null }))
	await page.addInitScript(() => {
		window.bulkMarker = crypto.randomUUID()
	})
	await page.routeWebSocket("**/api/live/ws", (socket) => {
		socket.send(JSON.stringify({ type: "hello", instance: "bulk-fixture" }))
		socket.onMessage(() => {})
	})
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
		if (method === "DELETE" && switchAt && path.endsWith("/" + switchAt)) {
			profile = "user-2"
			switchAt = ""
		}
		const expected = request.headers()["x-clara-expected-user"]
		if (expected && expected !== profile)
			return json({ message: "Profile changed. Refresh media before continuing." }, 409)
		if (path === "/api/bootstrap") return json({ activeUserId: profile, users: [], settings: {}, health: {} })
		if (path === "/api/settings") return json({ defaultModel: "Fixture", mcpServers: [] })
		if (path === "/api/health") return json({ llm: { ok: true, models: ["Fixture"] } })
		if (path === "/api/sessions") return json([])
		if (path === "/api/chat/queue") return json({ messages: [], run: null, historyRevision: "1" })
		if (path === "/api/media-generations") return json({ jobs: [] })
		if (path === "/api/media") {
			const search = url.searchParams.get("search") ?? "",
				offset = Number(url.searchParams.get("offset") ?? 0),
				limit = Number(url.searchParams.get("limit") ?? 48)
			const items =
					profile === "user-1"
						? [...assets.values()].filter((item) =>
								item.filename.toLowerCase().includes(search.toLowerCase()),
							)
						: [],
				body = { items: items.slice(offset, offset + limit), total: items.length, sizeBytes: items.length * 12 }
			if (heldList?.search === search) {
				const hold = heldList
				heldList = null
				hold.started.resolve()
				await hold.release.promise
			}
			return json(body)
		}
		if (path.startsWith("/api/assets/")) {
			const id = decodeURIComponent(path.slice("/api/assets/".length)),
				item = assets.get(id)
			return item ? json(item) : json({ message: "Not found" }, 404)
		}
		if (path.startsWith("/api/media/")) {
			const id = decodeURIComponent(path.slice("/api/media/".length))
			if (method === "DELETE") {
				assert.equal(expected, "user-1")
				deletes.push(id)
				if (failures.has(id)) return json({ message: "Delete unavailable" }, 503)
				assets.delete(id)
				if (heldDelete?.id === id) {
					const hold = heldDelete
					heldDelete = null
					hold.started.resolve()
					await hold.release.promise
				}
				if (lost.has(id)) return json({ message: "Delete receipt interrupted" }, 503)
				return json({ ok: true })
			}
			if (heldMeta?.id === id) {
				const hold = heldMeta
				heldMeta = null
				hold.started.resolve()
				await hold.release.promise
			}
			if (metaFailures.has(id)) return json({ message: "Metadata unavailable" }, 503)
			return assets.has(id) ? json(assets.get(id)) : json({ message: "Not found" }, 404)
		}
		return json({ message: "Isolated route unavailable" }, 503)
	})
	const base = `http://127.0.0.1:${fixture.port}`,
		root = page.locator("main.media-library"),
		dialog = page.getByRole("dialog", { name: "Delete selected files?", exact: true }),
		select = (id) => page.getByRole("checkbox", { name: "Select " + assets.get(id).filename, exact: true }),
		ready = async () => {
			await root.getByRole("checkbox", { name: "Select this page", exact: true }).waitFor()
			await page.waitForFunction(() => {
				const root = document.querySelector("main.media-library")
				return root?._x_dataStack?.[0]?.selectionBusy === false
			})
		},
		open = async () => {
			await page.goto(base + "/media")
			await ready()
		},
		confirm = async () => {
			await root.getByRole("button", { name: "Delete selected", exact: true }).click()
			await dialog.getByRole("button", { name: /^Delete \d+ files$/ }).click()
			await dialog.waitFor({ state: "hidden" })
			await ready()
		},
		pending = () => page.evaluate(() => JSON.parse(sessionStorage.getItem("clara-ui-media-delete:user-1") ?? "[]"))
	await open()
	await select("m1").check()
	await root.getByRole("button", { name: "Next", exact: true }).click()
	await ready()
	await select("m49").check()
	await root.getByRole("checkbox", { name: "Select this page", exact: true }).check()
	await root.getByText("3 selected", { exact: true }).waitFor()
	await root.getByRole("checkbox", { name: "Select this page", exact: true }).uncheck()
	await root.getByText("1 selected", { exact: true }).waitFor()
	await root.getByRole("button", { name: "Previous", exact: true }).click()
	await ready()
	assert.equal(await select("m1").isChecked(), true)
	await root.getByRole("button", { name: "Delete selected", exact: true }).click()
	await dialog.getByText("Landscape.png", { exact: true }).waitFor()
	await page.keyboard.press("Escape")
	await dialog.waitFor({ state: "hidden" })
	assert.deepEqual(deletes, [])
	// Invalidate selection immediately, and discard an older filtered response.
	const old = { search: "File 4", started: Promise.withResolvers(), release: Promise.withResolvers() }
	heldList = old
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("File 4")
	assert.equal(await select("m1").isDisabled(), true)
	await old.started.promise
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("Plain")
	await ready()
	await root.getByRole("button", { name: "Preview Plain.png", exact: true }).waitFor()
	old.release.resolve()
	await page.waitForTimeout(100)
	assert.equal(await root.locator(".asset-card").count(), 1)
	await root.getByRole("searchbox", { name: "Search media", exact: true }).fill("")
	await ready()
	for (const [id, text] of [
		["m1", "Painter"],
		["m2", "No adapters were enabled."],
		["m3", "Adapter information was not saved for this image."],
	]) {
		await root.getByRole("button", { name: "Preview " + assets.get(id).filename, exact: true }).click()
		const preview = page.getByRole("dialog", { name: "Media preview", exact: true })
		await preview
			.getByRole("region", { name: "Image adapters", exact: true })
			.getByText(text, { exact: true })
			.waitFor()
		if (id === "m1") await preview.getByText("paint · Strength 0.8", { exact: true }).waitFor()
		await preview.getByRole("button", { name: "Close media preview", exact: true }).click()
	}
	await select("m1").check()
	await select("m2").check()
	await select("m3").check()
	failures.add("m2")
	assets.delete("m3")
	await confirm()
	assert.deepEqual(deletes, ["m1", "m2"])
	assert.deepEqual(await pending(), [["m2", "Plain.png"]])
	assert.equal(await select("m2").isChecked(), true)
	failures.clear()
	await confirm()
	assert.deepEqual(await pending(), [])
	// An accepted delete with a lost reply remains pending until a canonical read proves it absent.
	await select("m4").check()
	lost.add("m4")
	const hold = { id: "m4", started: Promise.withResolvers(), release: Promise.withResolvers() }
	heldDelete = hold
	const deleting = confirm()
	await hold.started.promise
	metaFailures.add("m4")
	hold.release.resolve()
	await deleting
	assert.deepEqual(await pending(), [["m4", "File 04.txt"]])
	const count = deletes.length
	await page.reload()
	await ready()
	assert.equal(deletes.length, count)
	assert.deepEqual(await pending(), [["m4", "File 04.txt"]])
	metaFailures.clear()
	await root.getByRole("button", { name: "Check earlier deletions", exact: true }).click()
	await ready()
	assert.deepEqual(await pending(), [])
	assert.equal(deletes.length, count)
	// Navigation interrupts the old batch; canonical recovery never dispatches deletes.
	await select("m5").check()
	await select("m6").check()
	const exitHold = { id: "m5", started: Promise.withResolvers(), release: Promise.withResolvers() }
	heldDelete = exitHold
	await root.getByRole("button", { name: "Delete selected", exact: true }).click()
	await dialog.getByRole("button", { name: "Delete 2 files", exact: true }).click()
	await exitHold.started.promise
	await page.goto(base + "/more")
	exitHold.release.resolve()
	await open()
	assert.deepEqual(await pending(), [["m6", "File 06.txt"]])
	assert.ok(!deletes.includes("m6"))
	// Explicit retry keeps its original snapshot, independent of a newer selection.
	await select("m7").check()
	await root.getByRole("button", { name: "Retry remaining deletions", exact: true }).click()
	await dialog.getByText("File 06.txt", { exact: true }).waitFor()
	assert.equal(await dialog.getByText("File 07.txt", { exact: true }).count(), 0)
	await dialog.getByRole("button", { name: "Delete 1 files", exact: true }).click()
	await dialog.waitFor({ state: "hidden" })
	await ready()
	assert.equal(deletes.filter((id) => id === "m5").length, 1)
	assert.equal(deletes.filter((id) => id === "m6").length, 1)
	assert.ok(!deletes.includes("m7"))
	// A recovery 404 invalidates a list snapshot captured before the deletion completed.
	assets.set("m90", make("m90", { filename: "Earlier ghost.txt" }))
	await page.evaluate(() =>
		sessionStorage.setItem("clara-ui-media-delete:user-1", JSON.stringify([["m90", "Earlier ghost.txt"]])),
	)
	const listHold = { search: "", started: Promise.withResolvers(), release: Promise.withResolvers() },
		metaHold = { id: "m90", started: Promise.withResolvers(), release: Promise.withResolvers() }
	heldList = listHold
	heldMeta = metaHold
	await page.reload()
	await Promise.all([listHold.started.promise, metaHold.started.promise])
	assets.delete("m90")
	metaHold.release.resolve()
	await page.waitForFunction(() => sessionStorage.getItem("clara-ui-media-delete:user-1") === null)
	listHold.release.resolve()
	await ready()
	assert.equal(await root.getByRole("button", { name: "Preview Earlier ghost.txt", exact: true }).count(), 0)
	assert.equal(deletes.filter((id) => id === "m90").length, 0)
	// Preserve unread and damaged journals even when storage starts accepting writes again.
	const damaged = JSON.stringify([["m9", "File 09.txt"], { broken: true }])
	await page.evaluate((value) => sessionStorage.setItem("clara-ui-media-delete:user-1", value), damaged)
	await page.addInitScript(() => {
		const get = Storage.prototype.getItem,
			set = Storage.prototype.setItem
		Storage.prototype.getItem = function (key) {
			if (key === "clara-ui-media-delete:user-1" && sessionStorage.getItem("bulk-block-read") === "yes")
				throw Error("Storage temporarily unavailable")
			return get.call(this, key)
		}
		Storage.prototype.setItem = function (key, value) {
			if (
				key.startsWith("clara-ui-media-delete:user-1:recovery:") &&
				sessionStorage.getItem("bulk-block-backup") === "yes"
			)
				throw Error("Quota")
			return set.call(this, key, value)
		}
	})
	await page.evaluate(() => sessionStorage.setItem("bulk-block-backup", "yes"))
	await page.reload()
	await ready()
	await root
		.getByRole("region", { name: "Deletion recovery", exact: true })
		.getByText(/Its original is retained/)
		.waitFor()
	await select("m10").check()
	await confirm()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-media-delete:user-1")), damaged)
	await page.evaluate(() => {
		sessionStorage.removeItem("bulk-block-backup")
		sessionStorage.setItem("bulk-block-read", "yes")
	})
	await page.reload()
	await ready()
	await page.evaluate(() => sessionStorage.removeItem("bulk-block-read"))
	await select("m11").check()
	await confirm()
	assert.equal(
		await page.evaluate(
			(raw) =>
				sessionStorage.getItem("clara-ui-media-delete:user-1") === raw ||
				Object.keys(sessionStorage).some(
					(key) =>
						key.startsWith("clara-ui-media-delete:user-1:recovery:") && sessionStorage.getItem(key) === raw,
				),
			damaged,
		),
		true,
	)
	await page.evaluate(() => sessionStorage.removeItem("clara-ui-media-delete:user-1"))
	await page.reload()
	await ready()
	// Chat-scoped privacy changes do not reset the profile-owned media page.
	const marker = await page.evaluate(() => window.bulkMarker)
	await page.evaluate(() =>
		window.dispatchEvent(new CustomEvent("chat-access-revoked", { detail: { id: "unrelated" } })),
	)
	await page.waitForTimeout(100)
	assert.equal(await page.evaluate(() => window.bulkMarker), marker)
	assert.equal(new URL(page.url()).pathname, "/media")
	await select("m8").check()
	for (const width of [320, 390, 1280]) {
		await page.setViewportSize({ width, height: 844 })
		assert.ok(
			await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
			`Media overflow at ${width}`,
		)
		await root.getByRole("button", { name: "Delete selected", exact: true }).click()
		assert.ok(
			await dialog.evaluate((el) => el.getBoundingClientRect().width <= innerWidth),
			`Dialog overflow at ${width}`,
		)
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
	}
	// A different active account cannot execute the previous account's selection.
	await select("m7").check()
	switchAt = "m8"
	await root.getByRole("button", { name: "Delete selected", exact: true }).click()
	await dialog.getByRole("button", { name: /^Delete \d+ files$/ }).click()
	await page.waitForFunction(
		() =>
			document.querySelector("main.media-library") &&
			document.querySelector("main.media-library")._x_dataStack?.[0]?.profile === "user-2",
	)
	assert.ok(!deletes.includes("m7"))
	assert.ok(!deletes.includes("m8"))
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native media cross-page selection, filters, adapters, partial deletes, interrupted recovery, scope and layouts.",
	)
} finally {
	await fixture.close()
}
