export const fixtureServiceToken = "fixture-service-token"
export type ProfileRequest = (
	path: string,
	headers?: HeadersInit,
	body?: unknown,
	peer?: string,
) => Response | Promise<Response>
