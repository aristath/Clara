import type { Asset } from "@clara/shared"
import type { createClaraClient } from "../../../../../packages/clara-shared/src/client"
import { sameBytes } from "../files/stream-compare"
/** Resolve a lost upload reply only when an authorized saved file contains the original bytes. */
export async function findUploadedMedia(
	client: Pick<ReturnType<typeof createClaraClient>, "media">,
	fetcher: typeof fetch,
	file: File,
): Promise<Asset | null> {
	try {
		const result = await client.media.list({ source: "uploaded", search: file.name, limit: 100 })
		for (const asset of result.items) {
			if (asset.filename !== file.name || asset.sizeBytes !== file.size || asset.source === "breathing") continue
			try {
				const response = await fetcher(asset.url)
				if (response.ok && (await sameBytes(file.stream(), response.body))) return asset
			} catch {
				/* One unavailable candidate must not hide a healthy saved upload. */
			}
		}
	} catch {
		/* An unavailable read cannot confirm publication. */
	}
	return null
}
