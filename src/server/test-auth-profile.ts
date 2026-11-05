import { expect } from "vitest"
import baseline from "./testdata/auth-profile-baseline.json"

export const fixtureServiceToken = "fixture-service-token"
export type ProfileRequest = (
	path: string,
	headers?: HeadersInit,
	body?: unknown,
	peer?: string,
) => Response | Promise<Response>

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

export async function verifyAuthProfileScenario(request: ProfileRequest) {
	const token = fixtureServiceToken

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
}
