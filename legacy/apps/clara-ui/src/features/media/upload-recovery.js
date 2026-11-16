import { sameBytes } from "../files/stream-compare.js"
/** Resolve a lost upload reply only when an authorized saved file contains the original bytes. */
/** @param {ReturnType<typeof import("../../browser/client.js").createClaraClient>} client
 * @param {typeof fetch} fetcher
 * @param {File} file
 * @returns {Promise<import("../../browser/index.js").Asset|null>} */
export async function findUploadedMedia(client, fetcher, file) {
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
