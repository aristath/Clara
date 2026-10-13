import { expect, it } from "vitest"
import { POST } from "./route"
it("retires database chat indexing now that conversations are searchable files", () => {
	expect(() => POST()).toThrow(/Markdown/)
})
