// @vitest-environment jsdom
import { act, useState } from "react"
import { afterEach, expect, it } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { RecurrenceEditor } from "./RecurrenceEditor"

let view: RenderResult | undefined
afterEach(() => {
	view?.unmount()
	view = undefined
})
function Harness() {
	const [rule, setRule] = useState<Record<string, unknown> | null>({
		"@type": "RecurrenceRule",
		frequency: "monthly",
		interval: 2,
		until: "2028-12-31T23:59",
		byDay: [{ "@type": "NDay", day: "fr", nthOfPeriod: -1 }],
		byMonth: ["1", "5"],
		bySetPosition: [-1],
	})
	return (
		<>
			<RecurrenceEditor value={rule} onChange={setRule} />
			<output>{JSON.stringify(rule)}</output>
		</>
	)
}
function input(label: string): HTMLInputElement {
	const field = [...document.querySelectorAll("label")].find((node) => node.textContent === label)
	const control = document.getElementById(field!.htmlFor) as HTMLInputElement
	expect(control).toBeTruthy()
	return control
}
function type(label: string, value: string) {
	const control = input(label)
	act(() => {
		Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(control, value)
		control.dispatchEvent(new Event("input", { bubbles: true }))
	})
}
function value() {
	return JSON.parse(view!.container.querySelector("output")!.textContent) as { byDay: { nthOfPeriod?: number }[] }
}
it("edits advanced filters without losing ordinals, endings or partially typed lists", async () => {
	view = await renderUi(<Harness />)
	type("Days of month", "1, ")
	expect(input("Days of month").value).toBe("1, ")
	type("Days of month", "1, -1")
	type("Months", "2, 8")
	type("Nth weekday (optional)", "2")
	expect(value()).toMatchObject({
		frequency: "monthly",
		interval: 2,
		until: "2028-12-31T23:59",
		byDay: [{ "@type": "NDay", day: "fr", nthOfPeriod: 2 }],
		byMonth: ["2", "8"],
		byMonthDay: [1, -1],
		bySetPosition: [-1],
	})
})
it("provides controls for every recurrence filter and supports multiple weekday selectors", async () => {
	view = await renderUi(<Harness />)
	for (const label of [
		"Week starts on",
		"Months",
		"Days of month",
		"Days of year",
		"Week numbers",
		"Hours",
		"Minutes",
		"Seconds",
		"Positions in each period",
	])
		expect(input(label)).toBeTruthy()
	const add = [...view.container.querySelectorAll("button")].find((button) => button.textContent === "Add weekday")!
	act(() => add.click())
	expect(value().byDay).toHaveLength(2)
	expect(value().byDay[0].nthOfPeriod).toBe(-1)
})
