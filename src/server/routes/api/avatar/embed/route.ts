import type { RequestEvent } from "$lib/server/http-kit"
import { avatarEmbedHtml, normalizeAvatarTheme } from "$lib/server/avatar/embed"

export async function GET({ url }: RequestEvent): Promise<Response> {
	const theme = normalizeAvatarTheme(url.searchParams.get("theme"))
	return new Response(await avatarEmbedHtml(theme), {
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Content-Security-Policy": "frame-ancestors 'self'",
		},
	})
}
