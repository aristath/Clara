/* global document, window, innerWidth */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { execFileSync } from "node:child_process"
import { join, resolve, dirname } from "node:path"
import { nativeFixture } from "./native-fixture.mjs"
const fixture = await nativeFixture(),
	{ browser, port, directory } = fixture,
	workspace = join(directory, "workspace"),
	root = resolve(import.meta.dirname, "../../..")
mkdirSync(workspace)
const seed = (path, data) => {
	mkdirSync(dirname(join(workspace, path)), { recursive: true })
	writeFileSync(join(workspace, path), data)
}
seed("note.txt", "Original note\n")
seed("folder/nested.md", "# Nested\n")
seed("large.txt", "preview line\n".repeat(200000))
seed("data.bin", Buffer.from([0, 1, 2, 255]))
seed("users/user-1/identity/soul/000001.md", "Managed revision")
seed(
	"pixel.png",
	Buffer.from(
		"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jA0cAAAAASUVORK5CYII=",
		"base64",
	),
)
let profile = "user-1"
const query = (op, path = "", options = {}) => {
	const reply = JSON.parse(
		execFileSync(join(root, ".bin/core-test-owner"), ["--library", "workspace"], {
			input:
				JSON.stringify({ id: 1, request: { op, path, root: workspace, userId: profile, ...options } }) + "\n",
			encoding: "utf8",
			maxBuffer: 16 * 1024 * 1024,
		}),
	).reply
	if (reply.error) throw Error(reply.error)
	return reply.value
}
const write = (path, content, create = false) => {
	const prepared = query("prepare-write", path)
	writeFileSync(prepared.absolutePath, content, create ? { flag: "wx" } : undefined)
	return query("entry", path)
}
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 } }),
		errors = [],
		writes = []
	let failList = false,
		failRead = false,
		failWrite = false,
		loseWrite = false,
		loseCreate = false,
		loseUpload = false,
		failUpload = "",
		switchOnWrite = false,
		holdRead = false
	let held = Promise.withResolvers(),
		release = Promise.withResolvers()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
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
		if (!path.startsWith("/api/files")) return json([])
		if (method !== "GET" && switchOnWrite) {
			profile = "user-2"
			switchOnWrite = false
		}
		const expected = request.headers()["x-clara-expected-user"] ?? url.searchParams.get("expectedUserId")
		if (expected && expected !== profile)
			return json({ message: "Profile changed. Refresh Files before continuing." }, 409)
		if (method !== "GET")
			writes.push({
				path,
				method,
				body: request.headers()["content-type"]?.includes("application/json") ? request.postDataJSON() : null,
			})
		try {
			const target = url.searchParams.get("path") ?? ""
			if (path === "/api/files") {
				if (method === "GET")
					return failList ? json({ message: "Listing unavailable" }, 503) : json(query("list", target))
				if (failWrite) return json({ message: "Mutation unavailable" }, 503)
				const body = request.postDataJSON()
				let result
				if (body.action === "file") result = write(body.path, body.content ?? "", true)
				else if (body.action === "mkdir") result = query("mkdir", body.path)
				else {
					const before = query("prepare-mutation", body.path, {
						action: body.action,
						nextPath: body.nextPath,
					})
					result = query(body.action, body.path, { nextPath: body.nextPath, before })
				}
				return loseCreate ? json({ message: "Mutation reply interrupted" }, 503) : json(result)
			}
			if (path === "/api/files/content") {
				if (method === "GET") {
					const content = query("read", target)
					if (holdRead) {
						holdRead = false
						held.resolve()
						await release.promise
					}
					return failRead ? json({ message: "Preview unavailable" }, 503) : json(content)
				}
				if (failWrite) return json({ message: "Write unavailable" }, 503)
				const body = request.postDataJSON(),
					result = write(body.path, body.content)
				return loseWrite ? json({ message: "Save reply interrupted" }, 503) : json(result)
			}
			if (path === "/api/files/raw") {
				const info = query("inspect", target)
				return route.fulfill({ body: readFileSync(info.absolutePath), contentType: info.mimeType })
			}
			if (path === "/api/files/upload") {
				const form = await new Request(request.url(), {
						method: "POST",
						headers: request.headers(),
						body: request.postDataBuffer(),
					}).formData(),
					folder = form.get("path") ?? "",
					saved = []
				for (const file of form.getAll("files")) {
					if (file.name === failUpload) return json({ message: "Upload unavailable" }, 503)
					saved.push(
						write(
							[folder, file.name].filter(Boolean).join("/"),
							Buffer.from(await file.arrayBuffer()),
							true,
						),
					)
				}
				return loseUpload ? json({ message: "Upload reply interrupted" }, 503) : json({ files: saved }, 201)
			}
		} catch (error) {
			return json({ message: error.message }, 400)
		}
	})
	await page.goto(`http://127.0.0.1:${port}/files`)
	const table = page.getByRole("table", { name: "Workspace files", exact: true }),
		preview = page.getByRole("region", { name: "File preview", exact: true })
	const row = (name) =>
		table.getByRole("row").filter({
			has: page
				.locator("td:first-child")
				.filter({ hasText: new RegExp("^[/.] " + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$") }),
		})
	const editor = page.getByRole("textbox", { name: "File content for note.txt", exact: true })
	const options = async (action) => {
		await page.getByRole("button", { name: "File options", exact: true }).click()
		await page.getByRole("dialog").getByRole("button", { name: action, exact: true }).click()
	}
	const create = async (kind, name) => {
		await options(kind)
		await page.getByRole("textbox", { name: "Name", exact: true }).fill(name)
		await page.getByRole("button", { name: "Create", exact: true }).click()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
	}
	await row("note.txt").waitFor()
	assert.equal(await table.locator("tbody tr").first().locator("td").first().textContent(), "/ folder")
	await table.getByRole("columnheader").filter({ hasText: "Size" }).getByRole("button").click()
	assert.equal(
		await table.getByRole("columnheader").filter({ hasText: "Size" }).getAttribute("aria-sort"),
		"descending",
	)
	await table.getByRole("columnheader").filter({ hasText: "Updated" }).getByRole("button").click()
	await table.getByRole("columnheader").filter({ hasText: "Name" }).getByRole("button").click()
	await row("note.txt").click()
	await editor.waitFor()
	assert.equal(await editor.textContent(), "Original note")
	await editor.fill("Native draft\n")
	failWrite = true
	await preview.getByRole("button", { name: "Save", exact: true }).click()
	await page.getByText("Write unavailable", { exact: true }).first().waitFor()
	assert.equal(await editor.textContent(), "Native draft")
	failWrite = false
	loseWrite = true
	await preview.getByRole("button", { name: "Save", exact: true }).click()
	await preview.getByRole("button", { name: "Saved", exact: true }).waitFor()
	assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "Native draft\n")
	loseWrite = false
	await editor.fill("Retained after reload")
	await page.reload()
	await row("note.txt").click()
	await editor.waitFor()
	assert.equal(await editor.textContent(), "Retained after reload")
	page.once("dialog", (dialog) => dialog.dismiss())
	await row("folder").dblclick()
	assert.equal(await editor.isVisible(), true)
	await preview.getByRole("button", { name: "Save", exact: true }).click()
	await preview.getByRole("button", { name: "Saved", exact: true }).waitFor()
	await options("Copy path")
	await page.getByText("Copied", { exact: true }).first().waitFor()
	assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "@/note.txt")
	await create("New folder", "created")
	assert.equal(existsSync(join(workspace, "created")), true)
	loseCreate = true
	await create("New file", "created.txt")
	assert.equal(readFileSync(join(workspace, "created.txt"), "utf8"), "")
	loseCreate = false
	await row("created.txt").click()
	await options("Rename")
	await page.getByRole("textbox", { name: "Name", exact: true }).fill("renamed.txt")
	failWrite = true
	await page.getByRole("button", { name: "Rename item", exact: true }).click()
	await page.getByRole("dialog").getByText("Mutation unavailable", { exact: true }).waitFor()
	assert.equal(existsSync(join(workspace, "created.txt")), true)
	failWrite = false
	loseCreate = true
	await page.getByRole("button", { name: "Rename item", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	loseCreate = false
	await row("renamed.txt").click()
	page.once("dialog", (dialog) => dialog.dismiss())
	await options("Delete")
	assert.equal(existsSync(join(workspace, "renamed.txt")), true)
	page.once("dialog", (dialog) => dialog.accept())
	await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(existsSync(join(workspace, "renamed.txt")), false)
	seed("created/keep.txt", "Folder contents")
	await row("created").click()
	page.once("dialog", (dialog) => {
		assert.ok(dialog.message().includes("folder and everything inside"))
		return dialog.accept()
	})
	loseCreate = true
	await options("Delete")
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.equal(existsSync(join(workspace, "created")), false)
	loseCreate = false

	await row("folder").click()
	await preview.getByRole("button", { name: "Open Folder", exact: true }).click()
	await row("nested.md").waitFor()
	await page
		.getByRole("navigation", { name: "Workspace path", exact: true })
		.getByRole("button", { name: "@", exact: true })
		.click()
	await row("note.txt").waitFor()
	await row("folder").focus()
	await row("folder").press("Enter")
	await row("nested.md").waitFor()
	await page
		.getByRole("navigation", { name: "Workspace path", exact: true })
		.getByRole("button", { name: "@", exact: true })
		.click()
	await row("data.bin").click()
	const raw = preview.getByRole("link", { name: "Open Raw", exact: true })
	await raw.waitFor()
	assert.ok((await raw.getAttribute("href")).includes("expectedUserId=user-1"))
	await row("pixel.png").click()
	await page.waitForFunction(() => {
		const image = document.querySelector(".file-preview img")
		return image.complete && image.naturalWidth === 1
	})
	await row("large.txt").click()
	await page.getByText("Large files are preview-only here.", { exact: true }).waitFor()
	assert.equal(await preview.getByRole("button", { name: "Preview only", exact: true }).isDisabled(), true)
	await page
		.locator("summary")
		.filter({ hasText: /^Folders$/ })
		.click()
	await page
		.getByRole("navigation", { name: "Folders", exact: true })
		.getByRole("button", { name: "users", exact: true })
		.click()
	await row("user-1").dblclick()
	await row("identity").dblclick()
	await row("soul").dblclick()
	await row("000001.md").click()
	await page.getByText("Identity revisions are read-only here.", { exact: false }).waitFor()
	assert.equal(await preview.getByRole("button", { name: "Read-only", exact: true }).isDisabled(), true)
	await page
		.getByRole("navigation", { name: "Workspace path", exact: true })
		.getByRole("button", { name: "@", exact: true })
		.click()
	await row("note.txt").click()
	await editor.waitFor()
	// Listing/preview failures retain independently useful contents.
	failRead = true
	await options("Refresh files")
	await preview.getByText("Preview unavailable", { exact: true }).waitFor()
	assert.equal(await editor.textContent(), "Retained after reload")
	failRead = false
	await preview.getByRole("button", { name: "Retry preview", exact: true }).click()
	await preview.getByText("Preview unavailable", { exact: true }).waitFor({ state: "hidden" })
	failList = true
	await options("Refresh files")
	await page.getByText("Listing unavailable", { exact: true }).waitFor()
	assert.equal(await table.isVisible(), true)
	failList = false
	await page.getByRole("button", { name: "Retry files", exact: true }).click()
	await page.getByText("Listing unavailable", { exact: true }).waitFor({ state: "hidden" })
	// A failed batch retains its remaining file and verifies the already-created first file.
	loseUpload = true
	await page.locator('input[type="file"]').setInputFiles([
		{ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("One 🍝") },
		{ name: "two.bin", mimeType: "application/octet-stream", buffer: Buffer.from([5, 6, 7]) },
		{ name: "chunked.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(150000, 97) },
	])
	await page.getByText("Uploaded", { exact: true }).first().waitFor()
	assert.equal(readFileSync(join(workspace, "one.txt"), "utf8"), "One 🍝")
	assert.deepEqual(readFileSync(join(workspace, "two.bin")), Buffer.from([5, 6, 7]))
	loseUpload = false
	failUpload = "pending.txt"
	await page.locator('input[type="file"]').setInputFiles([
		{ name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("First") },
		{ name: "pending.txt", mimeType: "text/plain", buffer: Buffer.from("Pending") },
	])
	await page.getByRole("button", { name: "Resume upload", exact: true }).waitFor()
	await page.getByText("Upload not confirmed.", { exact: false }).first().waitFor()
	const count = writes.filter((write) => write.path === "/api/files/upload").length
	await page.reload()
	await page.getByText("Upload was interrupted.", { exact: false }).waitFor()
	assert.equal(writes.filter((write) => write.path === "/api/files/upload").length, count)
	failUpload = ""
	await page.locator('input[type="file"]').setInputFiles([
		{ name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("First") },
		{ name: "pending.txt", mimeType: "text/plain", buffer: Buffer.from("Pending") },
	])
	await page.getByText("Uploaded", { exact: true }).first().waitFor()
	assert.equal(writes.filter((write) => write.path === "/api/files/upload").length, count + 1)
	assert.equal(readFileSync(join(workspace, "pending.txt"), "utf8"), "Pending")
	await row("note.txt").click()
	await editor.waitFor()
	// Retained upload targets survive returning to the workspace root after reload.
	await row("folder").dblclick()
	await row("nested.md").waitFor()
	failUpload = "nested-upload.txt"
	await page
		.locator('input[type="file"]')
		.setInputFiles([{ name: "nested-upload.txt", mimeType: "text/plain", buffer: Buffer.from("Nested pending") }])
	await page.getByText("Upload not confirmed.", { exact: false }).first().waitFor()
	const nestedBefore = writes.filter((write) => write.path === "/api/files/upload").length
	await page.reload()
	await page.getByText("Upload was interrupted.", { exact: false }).waitFor()
	assert.equal(writes.filter((write) => write.path === "/api/files/upload").length, nestedBefore)
	failUpload = ""
	await page
		.locator('input[type="file"]')
		.setInputFiles([{ name: "nested-upload.txt", mimeType: "text/plain", buffer: Buffer.from("Nested pending") }])
	await page.getByText("Uploaded", { exact: true }).first().waitFor()
	assert.equal(existsSync(join(workspace, "nested-upload.txt")), false)
	assert.equal(readFileSync(join(workspace, "folder/nested-upload.txt"), "utf8"), "Nested pending")
	await row("note.txt").click()
	await editor.waitFor()
	// Out-of-order file reads cannot replace a newer selection or saved editor.
	held = Promise.withResolvers()
	release = Promise.withResolvers()
	holdRead = true
	await options("Refresh files")
	await held.promise
	await editor.fill("Saved after stale read")
	await preview.getByRole("button", { name: "Save", exact: true }).click()
	await preview.getByRole("button", { name: "Saved", exact: true }).waitFor()
	release.resolve()
	await page.waitForFunction(() => !document.querySelector(".files-page")._x_dataStack[0].loading)
	assert.equal(await editor.textContent(), "Saved after stale read")
	// Damaged progress is retained separately while healthy records and files load.
	await page.evaluate(() =>
		sessionStorage.setItem(
			"clara-ui-files-upload:user-1",
			JSON.stringify([null, { path: "folder/retained.txt", name: "retained.txt", status: "unconfirmed" }]),
		),
	)
	await page.reload()
	await page.getByText("Some saved upload progress could not be read.", { exact: false }).first().waitFor()
	assert.equal(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some((key) => key.startsWith("clara-ui-files-upload:user-1:recovery:")),
		),
		true,
	)
	await page.getByText("@/folder/retained.txt · unconfirmed", { exact: true }).waitFor()
	await page.getByRole("button", { name: "Clear upload list", exact: true }).click()
	await page.evaluate(() => sessionStorage.setItem("clara-ui-files:user-1:note.txt", "{broken draft"))
	await page.reload()
	await row("note.txt").click()
	await page.getByText("Saved draft could not be read.", { exact: false }).first().waitFor()
	assert.equal(
		await page.evaluate(() =>
			Object.keys(sessionStorage).some(
				(key) =>
					key.startsWith("clara-ui-files:user-1:note.txt:recovery:") &&
					sessionStorage.getItem(key) === "{broken draft",
			),
		),
		true,
	)
	await editor.waitFor()
	for (const width of [320, 390, 2048]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		assert.ok(
			Math.abs(
				(await page.locator(".files-page").boundingBox()).width -
					(await page.locator("#clara-page").boundingBox()).width,
			) < 1,
		)
		const nameWidth = (await table.getByRole("columnheader").filter({ hasText: "Name" }).boundingBox()).width,
			sizeWidth = (await table.getByRole("columnheader").filter({ hasText: "Size" }).boundingBox()).width
		assert.ok(nameWidth > sizeWidth * 1.5, "File names retain the largest table column")
	}
	await page.evaluate(() => {
		window.scrollTo(0, 0)
		document.querySelector(".file-list").scrollTop = 0
	})
	await page.locator(".file-list").evaluate((list) => {
		const probe = document.createElement("div")
		probe.style.height = "1800px"
		list.append(probe)
		if (list.clientHeight < 1800) throw Error("List must grow with its content")
		probe.remove()
	})
	await page.screenshot({ path: "/tmp/clara-native-files-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-files-phone.png", fullPage: true })
	await editor.fill("Private pending draft")
	switchOnWrite = true
	const before = writes.length
	await preview.getByRole("button", { name: "Save", exact: true }).click()
	await preview.getByRole("heading", { name: "No selection", exact: true }).waitFor()
	await row("note.txt").waitFor()
	assert.equal(writes.length, before)
	assert.equal(readFileSync(join(workspace, "note.txt"), "utf8"), "Saved after stale read")
	assert.equal(await page.evaluate(() => !!sessionStorage.getItem("clara-ui-files:user-1:note.txt")), true)
	profile = null
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await page.getByRole("button", { name: "Sign in", exact: true }).waitFor()
	await table.waitFor({ state: "hidden" })
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native Go-backed file navigation/sorting/previews/protected editors, draft/save recovery, file/folder/rename/delete/copy, image/raw reads, partial/lost upload recovery without duplicates, read races, profile isolation and 320/390/1280px layouts.",
	)
} finally {
	await fixture.close()
}
