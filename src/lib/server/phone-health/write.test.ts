import { describe, expect, it } from "vitest"
import { normalizePhoneHealthWrite } from "./write"

describe("Health Connect write validation", () => {
	it("normalizes instant, interval, series, nutrition, and reproductive records", () => {
		expect(
			normalizePhoneHealthWrite({ recordType: "weight", time: 100, values: { kilograms: 74.2 } }, 1_000),
		).toEqual({
			record_type: "weight",
			time: 100,
			values: { kilograms: 74.2 },
		})
		expect(
			normalizePhoneHealthWrite(
				{
					recordType: "heart_rate",
					startTime: 100,
					endTime: 200,
					values: {
						samples: [
							{ time: 110, beatsPerMinute: 70 },
							{ time: 150, beatsPerMinute: 75 },
						],
					},
				},
				1_000,
			),
		).toMatchObject({ values: { samples: [{ beatsPerMinute: 70 }, { beatsPerMinute: 75 }] } })
		expect(
			normalizePhoneHealthWrite(
				{
					recordType: "nutrition",
					startTime: 100,
					endTime: 200,
					values: {
						name: "Lunch",
						mealType: "lunch",
						energyKilocalories: 620,
						energyFromFatKilocalories: 120,
						nutrientsGrams: { protein: 35, biotin: 0.00003 },
					},
				},
				1_000,
			),
		).toMatchObject({ values: { mealType: "lunch", nutrientsGrams: { protein: 35 } } })
		expect(
			normalizePhoneHealthWrite(
				{ recordType: "sexual_activity", time: 100, values: { protection: "protected" } },
				1_000,
			),
		).toMatchObject({ values: { protection: "protected" } })
	})

	it("rejects wrong temporal shapes, unknown fields, unsafe bounds, and unordered samples", () => {
		expect(() =>
			normalizePhoneHealthWrite(
				{ recordType: "weight", startTime: 1, endTime: 2, values: { kilograms: 70 } },
				1_000,
			),
		).toThrow("health_write_time_invalid")
		expect(() =>
			normalizePhoneHealthWrite({ recordType: "weight", time: 1, values: { pounds: 150 } }, 1_000),
		).toThrow("health_write_values_invalid")
		expect(() =>
			normalizePhoneHealthWrite({ recordType: "oxygen_saturation", time: 1, values: { percentage: 101 } }, 1_000),
		).toThrow("health_write_percentage_invalid")
		expect(() =>
			normalizePhoneHealthWrite({ recordType: "weight", time: 301_001, values: { kilograms: 70 } }, 1_000),
		).toThrow("health_write_time_future")
		expect(() =>
			normalizePhoneHealthWrite(
				{
					recordType: "heart_rate",
					startTime: 100,
					endTime: 200,
					values: {
						samples: [
							{ time: 150, beatsPerMinute: 70 },
							{ time: 140, beatsPerMinute: 75 },
						],
					},
				},
				1_000,
			),
		).toThrow("health_write_samples_not_ordered")
		expect(() =>
			normalizePhoneHealthWrite({ recordType: "steps", startTime: 1, endTime: 2, values: { count: 0 } }, 1_000),
		).toThrow("health_write_count_invalid")
		expect(() =>
			normalizePhoneHealthWrite(
				{ recordType: "distance", startTime: 1, endTime: 2, values: { meters: 1_000_001 } },
				1_000,
			),
		).toThrow("health_write_meters_invalid")
		expect(() =>
			normalizePhoneHealthWrite(
				{
					recordType: "active_calories_burned",
					startTime: 1,
					endTime: 2,
					values: { kilocalories: 1_000_001 },
				},
				1_000,
			),
		).toThrow("health_write_kilocalories_invalid")
		expect(() =>
			normalizePhoneHealthWrite(
				{ recordType: "distance", startTime: 1, endTime: 1, values: { meters: 1 } },
				1_000,
			),
		).toThrow("health_write_time_range_invalid")
		expect(() =>
			normalizePhoneHealthWrite(
				{ recordType: "hydration", startTime: 1, endTime: 2, values: { liters: 101 } },
				1_000,
			),
		).toThrow("health_write_liters_invalid")
		expect(() =>
			normalizePhoneHealthWrite({ recordType: "basal_metabolic_rate", time: 1, values: { watts: 485 } }, 1_000),
		).toThrow("health_write_watts_invalid")
		expect(() =>
			normalizePhoneHealthWrite(
				{
					recordType: "menstruation_period",
					startTime: 1,
					endTime: 31 * 24 * 60 * 60_000 + 2,
					values: {},
				},
				Number.MAX_SAFE_INTEGER,
			),
		).toThrow("health_write_time_range_invalid")
	})
})
