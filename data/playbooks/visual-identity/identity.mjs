import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const source = readFileSync(new URL("./recipe.json", import.meta.url), "utf8")
const recipe = JSON.parse(source)
const subject = process.env.subject?.trim() || "Clara"
const key = (text) => text.normalize("NFKC").trim().toLowerCase()
if (!Array.isArray(recipe.identities)) throw new Error("Visual identity recipe requires identities")
const matches = recipe.identities.filter(
	(identity) =>
		typeof identity.subject === "string" &&
		[identity.subject, ...(identity.aliases ?? [])].some((name) => key(name) === key(subject)),
)
if (matches.length !== 1 || typeof matches[0].description !== "string" || !matches[0].description.trim())
	throw new Error(`Expected one nonempty text identity for ${subject}; edit visual-identity/recipe.json`)
process.stdout.write(
	JSON.stringify({
		subject: matches[0].subject,
		description: matches[0].description,
		recipe_sha256: createHash("sha256").update(source).digest("hex"),
	}),
)
