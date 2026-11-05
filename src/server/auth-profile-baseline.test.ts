import { beforeAll, expect, it } from "vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { HttpBindings } from "@hono/node-server"
import { CLARA_DIR, SHARED_DIR } from "$lib/server/core/paths"
import { saveProfiles } from "$lib/server/core/users"
import { createApp } from "./app"
import { withLocalServiceRequestMarker } from "./local-service-request"
import baseline from "./testdata/auth-profile-baseline.json"

import { fixtureServiceToken, verifyAuthProfileScenario } from "./test-auth-profile"

const app = createApp()
const token = fixtureServiceToken
beforeAll(async () => {
	// vitest.setup.ts supplies this disposable home before any application imports.
	expect(CLARA_DIR).toContain("clara-unit-home-")
	mkdirSync(SHARED_DIR, { recursive: true })
	await saveProfiles([
		{ id: "user-1", label: "John" },
		{ id: "user-2", label: "Mary" },
	])
	writeFileSync(join(SHARED_DIR, "service-auth.json"), JSON.stringify({ token }))
})

function request(path: string, headers: HeadersInit = {}, body?: unknown, peer = "192.0.2.10") {
	const input = new Request(`http://fixture${path}`, {
		method: body === undefined ? "GET" : "POST",
		headers,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	})
	return app.request(
		withLocalServiceRequestMarker(input, {
			incoming: { socket: { remoteAddress: peer } },
		} as HttpBindings),
	)
}
it.each(baseline.requests)("captures current HTTP admission: $name", async (sample) => {
	const response = await request(sample.path, sample.headers as HeadersInit | undefined, sample.body, sample.peer)
	expect(response.headers.get("content-type")).toBe("application/json")
	expect({ status: response.status, body: (await response.json()) as unknown }).toEqual(sample.expected)
	expect(response.headers.getSetCookie()).toEqual([])
})

it("preserves signed cookies, service/browser precedence, profile isolation and logout over the assembled app", () =>
	verifyAuthProfileScenario(request))
