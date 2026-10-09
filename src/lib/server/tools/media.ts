import { basename } from "node:path"
import { saveAssetFile, validAssetFilename } from "../chat/assets"
import { mimeTypeFor } from "../files/workspace"
import { requiredStringArg, type BuiltinTool } from "./types"

export const mediaTools: BuiltinTool[] = [
	{
		name: "save_media",
		definition: {
			type: "function",
			function: {
				name: "save_media",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						filename: { type: "string", description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: async ({ path, filename }) => {
			const source = requiredStringArg(path, "path")
			const name = validAssetFilename(filename === undefined ? basename(source) : filename)
			const asset = await saveAssetFile(source, name, mimeTypeFor(source))
			return {
				ok: true,
				text: `Saved [${asset.filename}](${asset.url}) to the media library (asset_id: ${asset.id}).`,
				data: { ...asset },
				artifacts: [{ type: asset.mimeType, id: asset.id, url: asset.url }],
				...(asset.mimeType.startsWith("image/")
					? { attachments: [{ assetId: asset.id, alt: asset.filename }] }
					: {}),
			}
		},
	},
]
