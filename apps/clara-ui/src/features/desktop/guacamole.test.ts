// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import type { GuacamoleLibrary } from "./guacamole.js"
afterEach(() => {
	delete window.Guacamole
	document.head.querySelectorAll("script").forEach((script) => script.remove())
	vi.resetModules()
})
it.each(["error", "load"])("allows another viewer load after an unsuccessful %s", async (event) => {
	const { loadGuacamole } = await import("./guacamole.js")
	const first = loadGuacamole()
	const rejected = expect(first).rejects.toThrow(event === "error" ? "Could not load" : "did not load")
	document.head.querySelector("script")!.dispatchEvent(new Event(event))
	await rejected
	const second = loadGuacamole()
	expect(second).not.toBe(first)
	const library = {} as GuacamoleLibrary
	window.Guacamole = library
	document.head.querySelector("script")!.dispatchEvent(new Event("load"))
	await expect(second).resolves.toBe(library)
	await expect(loadGuacamole()).resolves.toBe(library)
})
