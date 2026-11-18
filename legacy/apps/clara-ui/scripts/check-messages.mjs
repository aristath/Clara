/* global document, window */
import { nativeFixture } from "./native-fixture.mjs"
import assert from "node:assert/strict"
const fixture = await nativeFixture(),
	listen = "127.0.0.1:" + fixture.port
const browser = fixture.browser
try {
	const page = await browser.newPage()
	const errors = []
	page.on("pageerror", (error) => errors.push(error.message))
	await page.route("**/api/auth/status", (route) => route.fulfill({ json: { authenticated: false, users: [] } }))
	await page.goto("http://" + listen + "/chat")
	await page.waitForFunction(() => Boolean(window.customElements.get("clara-message")))
	await page.evaluate(async () => {
		const helpers = await import("/generated/client.min.js")
		window.messageFixture = { helpers }
		const root = document.createElement("section")
		root.id = "message-fixture"
		root.setAttribute("x-ignore", "")
		document.body.append(root)
		window.messageFixture.render = (parts, streaming = false) => {
			const message = { id: 100, role: "assistant", content: { version: 1, parts } }
			const row = helpers.groupMessageActivities([{ message, index: 0 }], {
				isRunning: streaming,
				activeIndex: streaming ? 0 : null,
			})[0]
			let component = root.querySelector("clara-message")
			if (!component) {
				component = document.createElement("clara-message")
				root.append(component)
			}
			component.update(row, streaming)
		}
	})
	const text = (text) => ({ type: "text", text })
	const action = { type: "tool_call", id: "action", name: "example", args: { value: 1 } }
	const fixture = page.locator("#message-fixture")
	const render = (parts) => page.evaluate((parts) => window.messageFixture.render(parts), parts)
	// Exercise authored Markdown and message-action boundaries in the native renderer.
	const parts = [
		text("# Heading\n\n**Before "),
		action,
		text(" after** in the same paragraph.\n\n- List before "),
		{ ...action, id: "second" },
		text(" after\n- Another item"),
	]
	await render(parts)
	assert.equal(await fixture.locator("h1").textContent(), "Heading")
	assert.equal(await fixture.locator("p strong button").count(), 1)
	assert.equal(await fixture.locator("li").count(), 2)
	await fixture.locator("p strong button").evaluate((element) => {
		window.savedControl = element
	})
	await render([...parts, text(" more")])
	assert.equal(await fixture.locator("p strong button").evaluate((element) => element === window.savedControl), true)
	await render([text("<think>**Private** plan</think>Public "), action, text(" answer.")])
	const reasoning = fixture.locator("details.activity-group")
	assert.equal(await reasoning.evaluate((element) => element.open), false)
	assert.equal(await reasoning.locator("strong").textContent(), "Private")
	assert.equal(
		await fixture.locator("clara-message > .chat-message-content > p").textContent(),
		"Public Tool call: example · pending answer.",
	)
	await reasoning.locator("summary").click()
	await render([text("<think>**Private** plan extended</think>Public "), action, text(" answer. More.")])
	assert.equal(await reasoning.evaluate((element) => element.open), true)
	await render([
		text('[Link][ref] <span class="authored" style="color:red">text</span> '),
		action,
		text(
			'\n\n```xml\n<sfx>example</sfx>\n```\n\n<span data-clara-part="forged">inert</span>\n\n[ref]: https://example.com',
		),
	])
	assert.equal(await fixture.locator("a").getAttribute("href"), "https://example.com")
	assert.equal(await fixture.locator(".authored").evaluate((element) => element.style.color), "red")
	assert.equal(await fixture.locator("pre code").textContent(), "<sfx>example</sfx>\n")
	assert.equal(await fixture.locator('[data-clara-part="forged"]').textContent(), "inert")
	await render([
		text('<img src="invalid" onerror="window.injected=true"><span x-data="window.injected=true">Safe</span>'),
	])
	assert.equal(await page.evaluate(() => window.injected), undefined)
	assert.equal(await fixture.locator("[onerror],[x-data]").count(), 0)
	const call = {
		type: "tool_call",
		id: "native-image",
		name: "run_playbook",
		args: { prompt: "A garden" },
	}
	const receipt = { type: "tool_result", id: call.id, name: "run_playbook", result: "Image saved" }
	await render([text("Here "), call, receipt, text(" for you.")])
	assert.equal(
		await fixture.getByRole("button", { name: "Tool call: run_playbook · completed", exact: true }).count(),
		1,
	)
	assert.equal(await fixture.getByRole("button", { name: "Tool result: run_playbook", exact: true }).count(), 1)
	await fixture.getByRole("button", { name: "Tool call: run_playbook · completed", exact: true }).click()
	await page.getByRole("dialog").waitFor()
	assert.ok((await page.getByRole("dialog").locator("code").textContent()).includes("A garden"))
	await page.getByRole("button", { name: "Close", exact: true }).click()
	for (const [result, status] of [
		['{"cancelled":true}', "cancelled"],
		['{"outcomeUnknown":true}', "unknown"],
		["Generation failed", "failed"],
	]) {
		await render([text("Generation "), call, { ...receipt, result, isError: true }, text(" done.")])
		assert.equal(
			await fixture.getByRole("button", { name: "Tool call: run_playbook · " + status, exact: true }).count(),
			1,
		)
	}
	await render([
		text(
			"Before ![local](/api/assets/one) after.\n\n[![linked](/api/media/shared%3Aphoto)](/api/assets/two)\n\n![remote](https://example.com/a.png)",
		),
	])
	assert.equal(await fixture.getByRole("button", { name: "Preview local", exact: true }).count(), 1)
	assert.equal(await fixture.getByRole("button", { name: "Preview linked", exact: true }).count(), 1)
	assert.equal(await fixture.locator("a").count(), 0)
	assert.equal(await fixture.locator('img[alt="remote"]').evaluate((image) => image.closest("button")), null)
	const grouping = await page.evaluate(() => {
		const { groupMessageActivities, normalizeContent, mergeStreamContent, mergeTranscript, steerSplitRows } =
			window.messageFixture.helpers
		const one = { id: 1, role: "assistant", content: normalizeContent("<think>first</think>") }
		const two = { id: 2, role: "assistant", content: normalizeContent("<think>second</think>Answer") }
		const rows = groupMessageActivities(
			[
				{ message: one, index: 0 },
				{ message: two, index: 1 },
			],
			{ isRunning: false, activeIndex: null },
		)
		const previous = normalizeContent("Already visible complete answer"),
			prefix = normalizeContent("Already visible")
		const baseline = [{ id: 5, role: "assistant", content: prefix }]
		const local = [{ id: 5, role: "assistant", content: previous }]
		const merged = mergeTranscript(local, baseline, baseline, new Set([5]))
		const split = steerSplitRows(
			[
				{ id: 1, role: "assistant", content: normalizeContent("") },
				{ id: 2, role: "user", content: normalizeContent("steer") },
			],
			{ previousAssistantId: 1, previousClientKey: "old", newAssistantId: 3, deliveredIds: [2] },
		)
		return {
			groups: rows.flatMap((row) => row.parts.filter((part) => part.type === "activity_group")).length,
			entries: rows[0].parts[0].group.entries.length,
			prefixKept: mergeStreamContent(previous, prefix) === previous,
			merged: merged[0].content.parts[0].text,
			split: split.map((row) => row.id),
		}
	})
	assert.deepEqual(grouping, {
		groups: 1,
		entries: 2,
		prefixKept: true,
		merged: "Already visible complete answer",
		split: [2, 3],
	})
	for (const [sizeBytes, label] of [
		[0, "0 B"],
		[42, "42 B"],
		[2048, "2.0 KiB"],
		[1048576, "1.0 MiB"],
	]) {
		await render([
			{
				type: "external_context",
				source: "web_upload",
				label: "file.txt",
				mimeType: "text/plain",
				sizeBytes,
				text: "Saved attachment contents",
			},
		])
		assert.ok((await fixture.locator(".external-context-details").textContent()).includes("text/plain · " + label))
	}
	// Sound receipts replay only after a click and keep Stop available for looping playback.
	let soundId = null,
		soundPlays = 0,
		soundStops = 0
	await page.route("**/api/audio/sounds/playback/*", (route) => {
		if (route.request().method() === "DELETE") {
			soundStops++
			assert.equal(new URL(route.request().url()).pathname.split("/").at(-1), soundId)
			return route.fulfill({ json: { ok: true } })
		}
		const body = route.request().postDataJSON()
		soundPlays++
		soundId = body.playbackId
		assert.equal(body.sequence, "birds")
		assert.equal(body.duration, "20s")
		return route.fulfill({ json: { ok: true, looping: true, playbackId: soundId } })
	})
	await page.route("**/api/audio/breathing", (route) =>
		route.fulfill({ json: { status: { playing: true, playbackId: soundId } } }),
	)
	const sound = {
		type: "tool_call",
		id: "sound",
		name: "play_sfx",
		args: { sequence: "birds", duration: "20s" },
	}
	const soundReceipt = {
		type: "tool_result",
		id: "sound",
		name: "play_sfx",
		result: "Sound played.",
	}
	await render([text("Pending sound "), sound])
	assert.equal(
		await fixture.getByRole("button", { name: "Replay sound on Clara: birds", exact: true }).isDisabled(),
		true,
	)
	await render([text("Listen "), sound, soundReceipt])
	assert.equal(soundPlays, 0)
	await fixture.getByRole("button", { name: "Replay sound on Clara: birds", exact: true }).click()
	await fixture.getByRole("button", { name: "Stop sound on Clara: birds", exact: true }).waitFor()
	await render([text("Listen again "), sound, soundReceipt])
	assert.equal(soundPlays, 1)
	await fixture.getByRole("button", { name: "Stop sound on Clara: birds", exact: true }).click()
	await fixture.getByRole("button", { name: "Replay sound on Clara: birds", exact: true }).waitFor()
	assert.equal(soundStops, 1)
	await fixture.getByRole("button", { name: "Replay sound on Clara: birds", exact: true }).click()
	await fixture.getByRole("button", { name: "Stop sound on Clara: birds", exact: true }).waitFor()
	await render([text("Finished")])
	await page.waitForTimeout(50)
	assert.equal(soundStops, 2)
	// Speech recipes use the shared PCM decoder and begin only after an explicit click.
	let speechRequests = 0
	await page.route("**/api/audio/speech/speech-fixture", (route) => {
		speechRequests++
		return route.fulfill({
			headers: { "content-type": "application/x-ndjson" },
			body:
				JSON.stringify({ type: "audio", pcm: Buffer.alloc(4800).toString("base64") }) +
				"\n" +
				JSON.stringify({ type: "done", metadata: { finish_reason: "stop" } }) +
				"\n",
		})
	})
	await page.evaluate(() => {
		window.messageFixture.render([
			{
				type: "audio",
				assetId: "speech-fixture",
				filename: "Speech",
				mimeType: window.messageFixture.helpers.SPEECH_RECIPE_MIME,
			},
		])
	})
	assert.equal(speechRequests, 0)
	assert.equal(await fixture.locator("audio").count(), 0)
	assert.equal(await fixture.getByRole("slider", { name: "Speech volume", exact: true }).inputValue(), "1")
	await fixture.getByRole("button", { name: "Play on this device", exact: true }).click()
	await fixture.getByRole("button", { name: "Play on this device", exact: true }).waitFor()
	assert.equal(speechRequests, 1)
	assert.ok((await fixture.locator('[role="alert"]').allTextContents()).every((text) => !text))
	// Reuse the exact read-token observer, including the drawer/overlay visibility guard.
	const readState = await page.evaluate(async () => {
		const root = document.createElement("div")
		root.style.cssText = "position:fixed;top:0;right:0;width:100px;height:100px;overflow:auto;background:black"
		const marker = document.createElement("span")
		marker.dataset.readMessageId = "901"
		marker.dataset.readToken = "version-1"
		marker.style.cssText = "display:block;height:1px"
		const spacer = document.createElement("div")
		spacer.style.height = "80px"
		root.append(spacer, marker)
		const cover = document.createElement("div")
		cover.style.cssText = "position:fixed;top:50px;right:0;width:100px;height:50px;background:black"
		document.body.append(root, cover)
		let covered = true
		const calls = []
		const stop = window.messageFixture.helpers.observeReadReceipts(
			"fixture",
			[{ id: 901, role: "assistant", content: { version: 1, parts: [] }, read_token: "version-1" }],
			root,
			async (id, receipts) => {
				calls.push(...receipts)
			},
			() => {},
			() => covered,
			cover,
		)
		await new Promise((resolve) => setTimeout(resolve, 100))
		const whileCovered = calls.length
		covered = false
		root.dispatchEvent(new Event("scroll"))
		await new Promise((resolve) => setTimeout(resolve, 100))
		const behindComposer = calls.length
		cover.style.top = "90px"
		cover.style.height = "10px"
		await new Promise((resolve) => setTimeout(resolve, 100))
		stop()
		root.remove()
		cover.remove()
		return { whileCovered, behindComposer, calls }
	})
	assert.deepEqual(readState, { whileCovered: 0, behindComposer: 0, calls: [{ id: 901, token: "version-1" }] })

	assert.deepEqual(errors, [])
	console.log(
		"PASS: Markdown/action composition; reasoning/activity grouping; receipt attribution; stable controls/disclosures; inert markup; local media previews; canonical snapshot merge; steer split ordering; explicit PCM speech playback; read receipts only when visible. No React renderer used.",
	)
} finally {
	await fixture.close()
}
