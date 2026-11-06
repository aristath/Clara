/* global document,window,innerWidth */
import assert from "node:assert/strict"
import { mkdir, writeFile, rm } from "node:fs/promises"
import { execFileSync } from "node:child_process"
import { resolve, join } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
import { enterFromMore } from "./navigation-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port, directory } = fixture,
	root = resolve(import.meta.dirname, "../../.."),
	core = join(directory, "core"),
	overlay = join(directory, "overlay")
await mkdir(core)
await mkdir(overlay)
const query = (op, args = {}) => {
	const reply = JSON.parse(
		execFileSync(join(root, ".bin/core-test-owner"), ["--library", "instructions"], {
			input: JSON.stringify({ id: 1, request: { op, coreRoot: core, overlayRoot: overlay, ...args } }) + "\n",
			encoding: "utf8",
		}),
	).reply.value
	if (reply.error) throw Error(reply.error)
	return reply.result
}
const mutation = (op, id, input) => query(op, { id, input, storage: query("prepare-write") })
for (const id of ["alpha", "overridden"]) {
	await mkdir(join(core, "skills", id), { recursive: true })
	await writeFile(
		join(core, "skills", id, "SKILL.md"),
		"---\nname: Core " + id + "\ndescription: Core description\n---\n# Core " + id + "\n\nCore instructions.\n",
	)
}
mutation("save-skill", "local", {
	name: "Local skill",
	description: "Local description",
	content: "# Local\n\nLocal instructions.",
	disabled: false,
})
mutation("save-skill", "overridden", {
	name: "Override",
	description: "Override description",
	content: "# Override\n\nLocal instructions.",
	disabled: false,
})
mutation("save-skill", "disabled", {
	name: "Disabled skill",
	description: "Disabled description",
	content: "# Disabled\n\nDisabled instructions.",
	disabled: true,
})
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let profile = "user-1",
		failList = false,
		failWrite = false,
		loseWrite = false,
		loseCreate = false,
		loseDelete = false,
		switchOnWrite = false,
		switchAfterWrite = false,
		failCreate = false,
		loseCreateAndRead = false,
		failAfterMutationList = false,
		holdList = false,
		heldList = Promise.withResolvers(),
		releaseList = Promise.withResolvers()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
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
		if (!path.startsWith("/api/skills")) return json([])
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		if (request.headers()["x-clara-expected-user"] && request.headers()["x-clara-expected-user"] !== profile)
			return json({ message: "Profile changed. Refresh skills before continuing." }, 409)
		if (!profile) return json({ message: "Sign in" }, 401)
		if (method !== "GET") writes.push({ path, method, body: request.postDataJSON() })
		try {
			if (path === "/api/skills") {
				if (method === "GET") {
					if (failList) return json({ message: "Skills unavailable" }, 503)
					const items = query("skill-records")
					if (holdList) {
						holdList = false
						heldList.resolve()
						await releaseList.promise
					}
					return json(items)
				}
				if (failCreate) return json({ message: "Create unavailable" }, 503)
				const input = request.postDataJSON(),
					id = query("unique-id", {
						id: input.id ?? input.name ?? "skill",
						existing: query("skill-records").map((item) => item.id),
					}),
					skill = mutation("save-skill", id, input)
				if (loseCreateAndRead) failList = true
				return loseCreate || loseCreateAndRead
					? json({ message: "Create reply interrupted" }, 503)
					: json(skill, 201)
			}
			const id = decodeURIComponent(path.split("/").at(-1))
			if (method === "GET") {
				const skill = query("skill-records").find((item) => item.id === id)
				return skill ? json(skill) : json({ message: "Skill not found" }, 404)
			}
			if (failWrite) return json({ message: "Write unavailable" }, 503)
			if (method === "PUT") {
				const saved = mutation("save-skill", id, request.postDataJSON())
				if (switchAfterWrite) {
					profile = "user-2"
					switchAfterWrite = false
				}
				return loseWrite ? json({ message: "Save reply interrupted" }, 503) : json(saved)
			}
			if (method === "DELETE") {
				const result = mutation(url.searchParams.get("reset") === "1" ? "reset-skill" : "delete-skill", id)
				if (failAfterMutationList) failList = true
				return loseDelete ? json({ message: "Delete reply interrupted" }, 503) : json(result)
			}
			return json({ message: "Unknown request" }, 404)
		} catch (error) {
			return json({ message: error.message }, 500)
		}
	})
	await page.goto(`http://127.0.0.1:${port}/skills`)
	const main = page.locator(".skills-page"),
		editor = page.getByRole("region", { name: "Skill editor", exact: true }),
		name = page.getByRole("textbox", { name: "Skill name", exact: true }),
		instructions = page.getByRole("textbox", { name: "Skill instructions", exact: true })
	const option = async (action) => {
		await page.getByRole("button", { name: "Skill options", exact: true }).click()
		await page
			.getByRole("dialog", { name: "Skill options", exact: true })
			.getByRole("button", { name: action, exact: true })
			.click()
	}
	const select = async (id) => {
		await page.getByRole("button", { name: "Select " + id, exact: true }).click()
		await editor.getByRole("heading", { name: id, exact: true }).waitFor()
	}
	const notice = async (text) =>
		main
			.getByRole("status")
			.filter({ hasText: new RegExp("^" + text + "$") })
			.waitFor()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await enterFromMore(page, "Skills", "/skills")
	await name.waitFor()
	assert.equal(await name.inputValue(), "Core alpha")
	assert.equal(await main.getByRole("button", { name: /^Select / }).count(), 4)
	await main.getByRole("region", { name: "Overlay skills", exact: true }).waitFor()
	await main.getByRole("region", { name: "Core skills", exact: true }).waitFor()
	await main.getByRole("region", { name: "Disabled skills", exact: true }).waitFor()
	await select("local")
	await name.fill("Edited local")
	page.once("dialog", (dialog) => dialog.dismiss())
	await page.getByRole("button", { name: "Select alpha", exact: true }).click()
	assert.equal(await name.inputValue(), "Edited local")
	await instructions.fill("# Edited\n\nNative instructions 🍝")
	await page.getByRole("textbox", { name: "Skill description", exact: true }).fill("Two\n  lines")
	failWrite = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /^Write unavailable$/ })
		.waitFor()
	assert.equal(await name.inputValue(), "Edited local")
	failWrite = false
	loseWrite = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await notice("Saved")
	loseWrite = false
	assert.equal(await page.getByRole("textbox", { name: "Skill description", exact: true }).inputValue(), "Two lines")
	assert.equal(query("skill-records").find((item) => item.id === "local").name, "Edited local")
	await name.fill("Unsaved")
	await editor.getByRole("button", { name: "Reset", exact: true }).click()
	assert.equal(await name.inputValue(), "Edited local")
	await editor.getByRole("checkbox", { name: "Disabled locally", exact: true }).check()
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await notice("Saved")
	assert.equal(query("skill-records").find((item) => item.id === "local").disabled, true)
	await select("overridden")
	page.once("dialog", (dialog) => dialog.accept())
	loseDelete = true
	await option("Reset Overlay")
	await notice("Reset")
	loseDelete = false
	assert.equal(query("skill-records").find((item) => item.id === "overridden").hasOverlay, false)
	await select("alpha")
	page.once("dialog", (dialog) => dialog.accept())
	loseDelete = true
	await option("Disable")
	await notice("Disabled")
	loseDelete = false
	assert.equal(query("skill-records").find((item) => item.id === "alpha").disabled, true)
	page.once("dialog", (dialog) => dialog.accept())
	await option("Reset Overlay")
	await notice("Reset")
	assert.equal(query("skill-records").find((item) => item.id === "alpha").disabled, false)
	loseCreate = true
	await option("New skill")
	await notice("Created")
	loseCreate = false
	await editor.getByRole("heading", { name: "new-skill", exact: true }).waitFor()
	assert.equal(query("skill-records").filter((item) => item.id.startsWith("new-skill")).length, 1)
	await name.fill("Reloaded draft")
	await page.reload()
	await select("new-skill")
	assert.equal(await name.inputValue(), "Reloaded draft")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await notice("Saved")
	page.once("dialog", (dialog) => dialog.accept())
	loseDelete = true
	await option("Delete")
	await notice("Deleted")
	loseDelete = false
	assert.equal(
		query("skill-records").some((item) => item.id === "new-skill"),
		false,
	)
	failList = true
	await option("Refresh skills")
	await main
		.getByRole("alert")
		.filter({ hasText: /^Skills unavailable$/ })
		.waitFor()
	assert.equal(await main.getByRole("button", { name: /^Select / }).count(), 4)
	failList = false
	await main.getByRole("button", { name: "Retry skills", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /^Skills unavailable$/ })
		.waitFor({ state: "hidden" })
	// Earlier list reads and refreshed server data cannot erase a draft or an acknowledged save.
	await select("local")
	holdList = true
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await heldList.promise
	await name.fill("Saved during held read")
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await notice("Saved")
	releaseList.resolve()
	await page.waitForFunction(() => !document.querySelector(".skills-page")._x_dataStack[0].loading)
	assert.equal(await name.inputValue(), "Saved during held read")
	await name.fill("My unsaved skill")
	mutation("save-skill", "local", {
		name: "External edit",
		description: "Changed elsewhere",
		content: "External instructions.",
		disabled: false,
	})
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main
		.getByText(
			"This skill changed since the draft started. Reset to load the latest, or save your edits to replace it.",
			{ exact: true },
		)
		.waitFor()
	assert.equal(await name.inputValue(), "My unsaved skill")
	await editor.getByRole("button", { name: "Reset", exact: true }).click()
	assert.equal(await name.inputValue(), "External edit")

	// An unknown create survives reload without another POST, then resolves from the canonical store.
	loseCreateAndRead = true
	await option("New skill")
	await main
		.getByRole("alert")
		.filter({ hasText: /New skill was not confirmed/ })
		.waitFor()
	const beforeRecovery = writes.filter((item) => item.path === "/api/skills" && item.method === "POST").length
	await page.reload()
	await main
		.getByRole("alert")
		.filter({ hasText: /^Skills unavailable$/ })
		.waitFor()
	assert.equal(writes.filter((item) => item.path === "/api/skills" && item.method === "POST").length, beforeRecovery)
	loseCreateAndRead = false
	failList = false
	await main.getByRole("button", { name: "Retry skills", exact: true }).click()
	await notice("New skill recovered: new-skill")
	await editor.getByRole("heading", { name: "new-skill", exact: true }).waitFor()
	assert.equal(writes.filter((item) => item.path === "/api/skills" && item.method === "POST").length, beforeRecovery)
	assert.equal(query("skill-records").filter((item) => item.id === "new-skill").length, 1)
	failCreate = true
	await option("New skill")
	await main
		.getByRole("alert")
		.filter({ hasText: /New skill was not confirmed/ })
		.waitFor()
	const beforeCheck = writes.length
	await main.getByRole("button", { name: "Check new skill", exact: true }).click()
	await main
		.getByRole("alert")
		.filter({ hasText: /A previous create was not confirmed/ })
		.waitFor()
	assert.equal(writes.length, beforeCheck)
	page.once("dialog", (dialog) => dialog.accept())
	await main.getByRole("button", { name: "Clear unconfirmed create", exact: true }).click()
	failCreate = false

	// Resetting a custom-only overlay removes it; a failed follow-up read does not invite an unsafe save.
	await select("local")
	page.once("dialog", (dialog) => dialog.accept())
	failAfterMutationList = true
	await option("Reset Overlay")
	await main
		.getByRole("alert")
		.filter({ hasText: /Reset. Refresh skills to load the saved version/ })
		.waitFor()
	assert.equal(
		query("skill-records").some((item) => item.id === "local"),
		false,
	)
	assert.equal(await editor.getByRole("button", { name: "Save", exact: true }).isDisabled(), true)
	failAfterMutationList = false
	failList = false
	await option("Refresh skills")
	await page.waitForFunction(() => !document.querySelector(".skills-page")._x_dataStack[0].staleSelection)

	// Retain malformed draft and create-journal originals when quarantine storage is unavailable.
	await select("disabled")
	await page.evaluate(() => {
		sessionStorage.setItem("clara-ui-skill-draft:user-1:alpha", "broken draft")
		sessionStorage.setItem("clara-ui-skill-create:user-1", "broken create")
		window.originalSkillsStorage = Storage.prototype.setItem
		Storage.prototype.setItem = function (key, value) {
			if (key.includes(":recovery:")) throw Error("Quota")
			return window.originalSkillsStorage.call(this, key, value)
		}
		document.querySelector(".skills-page")._x_dataStack[0].restorePending()
	})
	await select("alpha")
	await main
		.getByRole("alert")
		.filter({ hasText: /Saved skill draft could not be read/ })
		.waitFor()
	await name.fill("Local edit while quota fails")
	await editor.getByRole("button", { name: "Reset", exact: true }).click()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-skill-draft:user-1:alpha")), "broken draft")
	await option("New skill")
	await notice("Created")
	assert.equal(await page.evaluate(() => document.querySelector(".skills-page")._x_dataStack[0].draftBlocked), false)
	await name.fill("Healthy new draft")
	await page.waitForFunction(() =>
		sessionStorage.getItem("clara-ui-skill-draft:user-1:new-skill-2")?.includes("Healthy new draft"),
	)
	await editor.getByRole("button", { name: "Reset", exact: true }).click()
	assert.equal(await page.evaluate(() => sessionStorage.getItem("clara-ui-skill-create:user-1")), "broken create")
	await page.evaluate(() => {
		Storage.prototype.setItem = window.originalSkillsStorage
		sessionStorage.removeItem("clara-ui-skill-draft:user-1:alpha")
		sessionStorage.removeItem("clara-ui-skill-create:user-1")
	})

	for (const width of [320, 390, 2048]) {
		await page.setViewportSize({ width, height: 844 })
		await page.evaluate(
			() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))),
		)
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		assert.ok(
			Math.abs(
				(await page.locator(".skills-page").boundingBox()).width -
					(await page.locator("#clara-page").boundingBox()).width,
			) < 1,
		)
	}
	await page.locator(".skills-list").evaluate((list) => {
		const probe = document.createElement("div")
		probe.style.height = "1800px"
		list.append(probe)
		if (list.clientHeight < 1800) throw Error("List must grow with its content")
		probe.remove()
	})
	await page.screenshot({ path: "/tmp/clara-native-skills-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-skills-phone.png" })
	// Reject a switched profile before writes and discard stale private drafts after an accepted write.
	await select("alpha")
	await name.fill("Must not be saved")
	const beforeSwitch = writes.length
	switchOnWrite = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".skills-page")?._x_dataStack?.[0]?.profile === "user-2")
	assert.equal(writes.length, beforeSwitch)
	assert.equal(query("skill-records").find((item) => item.id === "alpha").name, "Core alpha")
	await page.waitForLoadState("networkidle")
	profile = "user-1"
	await page.reload()
	await name.waitFor()
	await name.fill("Accepted before profile switch")
	switchAfterWrite = true
	await editor.getByRole("button", { name: "Save", exact: true }).click()
	await page.waitForFunction(() => document.querySelector(".skills-page")?._x_dataStack?.[0]?.profile === "user-2")
	assert.equal(query("skill-records").find((item) => item.id === "alpha").name, "Accepted before profile switch")
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("Sign in to view skills.", { exact: true }).waitFor()
	assert.equal(await main.getByRole("button", { name: /^Select / }).count(), 0)
	profile = "user-1"
	await page.evaluate(() => window.dispatchEvent(new Event("clara-authenticated")))
	await page.waitForFunction(() => document.querySelector(".skills-page")?._x_dataStack?.[0]?.profile === "user-1")
	await name.waitFor()

	await page.waitForFunction(() => !document.querySelector(".skills-page")._x_dataStack[0].loading)
	if (await editor.getByRole("button", { name: "Reset", exact: true }).isEnabled())
		await editor.getByRole("button", { name: "Reset", exact: true }).click()
	await rm(join(core, "skills"), { recursive: true })
	await rm(join(overlay, "skills"), { recursive: true })
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await main.getByText("No skills yet.", { exact: true }).waitFor()
	assert.equal(await main.getByRole("button", { name: /^Select / }).count(), 0)
	await editor.getByRole("heading", { name: "No skill selected", exact: true }).waitFor()
	assert.deepEqual(errors, [])
	console.log(
		"PASS: real Go-backed native Skills navigation/groups/editor, save/enable/disable/reset/delete, interrupted writes/create reload recovery without replay, stale reads/external edits, damaged journals/quota, profile/sign-in boundaries and responsive layouts.",
	)
} finally {
	await fixture.close()
}
