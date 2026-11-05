import { beforeAll, expect, it } from "vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { HttpBindings } from "@hono/node-server"
import { CLARA_DIR, SHARED_DIR } from "$lib/server/core/paths"
import { saveProfiles } from "$lib/server/core/users"
import { createApp } from "./app"
import { withLocalServiceRequestMarker } from "./local-service-request"
import baseline from "./testdata/auth-profile-baseline.json"

const app = createApp()
const token = "fixture-service-token"
beforeAll(async () => {
	// vitest.setup.ts supplies this disposable home before any application imports.
	expect(CLARA_DIR).toContain("clara-unit-home-")
	mkdirSync(SHARED_DIR, { recursive: true })
	await saveProfiles([
		{ id: "ari", label: "Ari" },
		{ id: "bea", label: "Bea" },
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
function cookies(response: Response) {
	return response.headers
		.getSetCookie()
		.map((header) => {
			const [pair, ...attributes] = header.split("; ")
			const index = pair.indexOf("="),
				name = pair.slice(0, index),
				value = decodeURIComponent(pair.slice(index + 1))
			return {
				name,
				value: name === "clara_auth" && value ? "<signed-session>" : value,
				attributes: attributes.sort(),
			}
		})
		.sort((a, b) => a.name.localeCompare(b.name))
}
function cookieHeader(response: Response) {
	return response.headers
		.getSetCookie()
		.map((header) => header.split(";")[0])
		.join("; ")
}

it.each(baseline.requests)("captures current HTTP admission: $name", async (sample) => {
	const response = await request(sample.path, sample.headers as HeadersInit | undefined, sample.body, sample.peer)
	expect(response.headers.get("content-type")).toBe("application/json")
	expect({ status: response.status, body: (await response.json()) as unknown }).toEqual(sample.expected)
	expect(response.headers.getSetCookie()).toEqual([])
})

it("preserves signed cookies, service/browser precedence, profile isolation and logout over the assembled app", async () => {
	const login = await request("/api/auth/login", {}, { userId: "ari", pin: "0000" })
	expect({ status: login.status, body: (await login.json()) as unknown, cookies: cookies(login) }).toEqual(
		baseline.login,
	)
	const browser = { cookie: cookieHeader(login) }
	const service = { "x-clara-service-token": token, "x-clara-service-user": "bea" }
	const bea = await request("/api/sessions", service, { name: "Bea history" })
	expect(bea.status).toBe(201)
	const beaSession = (await bea.json()) as { id: string }
	const ari = await request("/api/sessions", { ...browser, ...service }, { name: "Ari history" })
	expect(ari.status).toBe(201)
	const ariSession = (await ari.json()) as { id: string }
	expect(ariSession.id).not.toBe(beaSession.id)

	const listed = async (headers: HeadersInit) => {
		const response = await request("/api/sessions", headers)
		expect(response.status).toBe(200)
		return ((await response.json()) as { id: string; name: string }[]).map(({ id, name }) => ({ id, name }))
	}
	expect(await listed(browser)).toEqual([{ id: ariSession.id, name: "Ari history" }])
	expect(await listed(service)).toEqual([{ id: beaSession.id, name: "Bea history" }])
	expect(await listed({ authorization: `Bearer ${token}`, "x-clara-service-user": "bea" })).toEqual([
		{ id: beaSession.id, name: "Bea history" },
	])
	for (const [headers, id] of [
		[browser, beaSession.id],
		[service, ariSession.id],
	] as const) {
		const response = await request(`/api/sessions/${id}`, headers)
		expect({ status: response.status, body: (await response.json()) as unknown }).toEqual({
			status: 404,
			body: { message: "Session not found" },
		})
	}
	const spoofedSelection = { cookie: browser.cookie.replace("clara_user=ari", "clara_user=bea") }
	expect(await listed(spoofedSelection)).toEqual([{ id: ariSession.id, name: "Ari history" }])
	const switched = await request("/api/users/active", browser, { userId: "bea", pin: "0000" })
	expect(switched.status).toBe(200)
	expect(await switched.json()).toEqual({ ok: true, userId: "bea" })
	expect(await listed({ cookie: cookieHeader(switched) })).toEqual([{ id: beaSession.id, name: "Bea history" }])

	const logout = await request("/api/auth/logout", browser, {})
	expect({ status: logout.status, body: (await logout.json()) as unknown, cookies: cookies(logout) }).toEqual(
		baseline.logout,
	)
	expect((await request("/api/sessions")).status).toBe(401)
})
