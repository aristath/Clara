import { describe, expect, it } from "vitest"
import { contrastRatio, todoTagColors, type TodoTagFlavor } from "./todo-tag-colors.js"

describe("todo tag colors", () => {
	it("uses the same stable case-insensitive main-tag mapping", () => {
		for (const flavor of ["latte", "mocha"] satisfies TodoTagFlavor[]) {
			expect(todoTagColors("  Studio  ", flavor)).toEqual(todoTagColors("studio", flavor))
			expect(todoTagColors("", flavor)).toBeNull()
			expect(
				new Set(Array.from({ length: 1_000 }, (_, index) => todoTagColors(`tag-${index}`, flavor)?.container))
					.size,
			).toBe(14)
		}
	})

	it("keeps every generated task row readable in light and dark themes", () => {
		for (const flavor of ["latte", "mocha"] satisfies TodoTagFlavor[]) {
			for (let index = 0; index < 1_000; index += 1) {
				const colors = todoTagColors(`tag-${index}`, flavor)
				expect(colors).not.toBeNull()
				expect(contrastRatio(colors!.content, colors!.container)).toBeGreaterThanOrEqual(4.5)
			}
		}
	})
})
