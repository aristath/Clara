import { describe, expect, it } from "vitest"
import { PHONE_HEALTH_CATEGORIES, PHONE_HEALTH_RECORDS, phoneHealthRecordDefinition } from "./catalog"

describe("phone health catalog", () => {
	it("has unique stable identifiers and covers every committed category", () => {
		expect(new Set(PHONE_HEALTH_RECORDS.map((record) => record.id)).size).toBe(PHONE_HEALTH_RECORDS.length)
		expect(new Set(PHONE_HEALTH_RECORDS.map((record) => record.category))).toEqual(new Set(PHONE_HEALTH_CATEGORIES))
		expect(phoneHealthRecordDefinition("heart_rate")).toMatchObject({ category: "vitals", temporal: "series" })
		expect(phoneHealthRecordDefinition("medical_record")).toBeNull()
	})
})
