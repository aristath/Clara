import { phoneHealthRecordDefinition, type PhoneHealthRecordType } from "./catalog"

export interface PhoneHealthWriteRequest {
	recordType: PhoneHealthRecordType
	time?: number
	startTime?: number
	endTime?: number
	values: Record<string, unknown>
}

const MAX_TEXT = 4_000
const MAX_CLOCK_SKEW_MS = 5 * 60_000
const EXERCISE_TYPES = new Set([
	"badminton",
	"baseball",
	"basketball",
	"biking",
	"biking_stationary",
	"boot_camp",
	"boxing",
	"calisthenics",
	"cricket",
	"dancing",
	"elliptical",
	"exercise_class",
	"fencing",
	"football_american",
	"football_australian",
	"frisbee_disc",
	"golf",
	"guided_breathing",
	"gymnastics",
	"handball",
	"high_intensity_interval_training",
	"hiking",
	"ice_hockey",
	"ice_skating",
	"martial_arts",
	"paddling",
	"paragliding",
	"pilates",
	"racquetball",
	"rock_climbing",
	"roller_hockey",
	"rowing",
	"rowing_machine",
	"rugby",
	"running",
	"running_treadmill",
	"sailing",
	"scuba_diving",
	"skating",
	"skiing",
	"snowboarding",
	"snowshoeing",
	"soccer",
	"softball",
	"squash",
	"stair_climbing",
	"stair_climbing_machine",
	"strength_training",
	"stretching",
	"surfing",
	"swimming_open_water",
	"swimming_pool",
	"table_tennis",
	"tennis",
	"volleyball",
	"walking",
	"water_polo",
	"weightlifting",
	"wheelchair",
	"other_workout",
	"yoga",
])
const SLEEP_STAGES = new Set(["awake", "sleeping", "out_of_bed", "awake_in_bed", "light", "deep", "rem", "unknown"])
const MEAL_TYPES = new Set(["breakfast", "lunch", "dinner", "snack", "unknown"])
const BODY_POSITIONS = new Set(["standing", "sitting", "lying_down", "reclining", "unknown"])
const BLOOD_PRESSURE_LOCATIONS = new Set(["left_wrist", "right_wrist", "left_upper_arm", "right_upper_arm", "unknown"])
const SPECIMEN_SOURCES = new Set([
	"interstitial_fluid",
	"capillary_blood",
	"plasma",
	"serum",
	"tears",
	"whole_blood",
	"unknown",
])
const RELATIONS_TO_MEAL = new Set(["before_meal", "after_meal", "fasting", "general", "unknown"])
const TEMPERATURE_LOCATIONS = new Set([
	"armpit",
	"finger",
	"forehead",
	"mouth",
	"rectum",
	"temporal_artery",
	"toe",
	"ear",
	"wrist",
	"vagina",
	"unknown",
])
const MENSTRUATION_FLOWS = new Set(["light", "medium", "heavy", "unknown"])
const CERVICAL_MUCUS_APPEARANCES = new Set(["dry", "sticky", "creamy", "watery", "egg_white", "unusual", "unknown"])
const CERVICAL_MUCUS_SENSATIONS = new Set(["light", "medium", "heavy", "unknown"])
const OVULATION_RESULTS = new Set(["negative", "positive", "high", "inconclusive"])
const SEXUAL_ACTIVITY_PROTECTION = new Set(["protected", "unprotected", "unknown"])
const NUTRIENTS = new Set([
	"biotin",
	"protein",
	"totalCarbohydrate",
	"totalFat",
	"saturatedFat",
	"unsaturatedFat",
	"monounsaturatedFat",
	"polyunsaturatedFat",
	"transFat",
	"sugar",
	"dietaryFiber",
	"sodium",
	"calcium",
	"chloride",
	"chromium",
	"copper",
	"iron",
	"magnesium",
	"manganese",
	"phosphorus",
	"potassium",
	"selenium",
	"zinc",
	"caffeine",
	"cholesterol",
	"vitaminA",
	"vitaminB6",
	"vitaminB12",
	"vitaminC",
	"vitaminD",
	"vitaminE",
	"vitaminK",
	"thiamin",
	"riboflavin",
	"niacin",
	"folate",
	"folicAcid",
	"iodine",
	"molybdenum",
	"pantothenicAcid",
])
const MACRONUTRIENTS = new Set([
	"protein",
	"totalCarbohydrate",
	"totalFat",
	"saturatedFat",
	"unsaturatedFat",
	"monounsaturatedFat",
	"polyunsaturatedFat",
	"transFat",
	"sugar",
	"dietaryFiber",
])

// Tool-facing field types; record-specific fields, units, and ranges are validated below.
export const PHONE_HEALTH_VALUES_SCHEMA = {
	type: "object",
	properties: {
		...Object.fromEntries(
			[
				"meters",
				"kilocalories",
				"floors",
				"systolicMmHg",
				"diastolicMmHg",
				"millimolesPerLiter",
				"percentage",
				"breathsPerMinute",
				"celsius",
				"kilograms",
				"watts",
				"energyKilocalories",
				"energyFromFatKilocalories",
				"liters",
			].map((field) => [field, { type: "number" }]),
		),
		count: { type: "integer" },
		beatsPerMinute: { type: "integer" },
		title: { type: "string" },
		notes: { type: "string" },
		name: { type: "string" },
		exerciseType: { type: "string", enum: [...EXERCISE_TYPES] },
		mealType: { type: "string", enum: [...MEAL_TYPES] },
		bodyPosition: { type: "string", enum: [...BODY_POSITIONS] },
		measurementLocation: {
			type: "string",
			enum: [...new Set([...BLOOD_PRESSURE_LOCATIONS, ...TEMPERATURE_LOCATIONS])],
		},
		specimenSource: { type: "string", enum: [...SPECIMEN_SOURCES] },
		relationToMeal: { type: "string", enum: [...RELATIONS_TO_MEAL] },
		flow: { type: "string", enum: [...MENSTRUATION_FLOWS] },
		appearance: { type: "string", enum: [...CERVICAL_MUCUS_APPEARANCES] },
		sensation: { type: "string", enum: [...CERVICAL_MUCUS_SENSATIONS] },
		result: { type: "string", enum: [...OVULATION_RESULTS] },
		protection: { type: "string", enum: [...SEXUAL_ACTIVITY_PROTECTION] },
		nutrientsGrams: {
			type: "object",
			properties: Object.fromEntries([...NUTRIENTS].map((field) => [field, { type: "number" }])),
		},
		stages: {
			type: "array",
			items: {
				type: "object",
				properties: {
					startTime: { type: "integer" },
					endTime: { type: "integer" },
					stage: { type: "string", enum: [...SLEEP_STAGES] },
				},
			},
		},
		samples: {
			type: "array",
			items: { type: "object", properties: { time: { type: "integer" }, beatsPerMinute: { type: "integer" } } },
		},
	},
} as const

function requiredObject(value: unknown, error: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(error)
	return value as Record<string, unknown>
}

function exactFields(value: Record<string, unknown>, allowed: readonly string[], error: string): void {
	const fields = new Set(allowed)
	if (Object.keys(value).some((key) => !fields.has(key))) throw new Error(error)
}

function finite(value: unknown, field: string, min: number, max: number, integer = false): number {
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		value < min ||
		value > max ||
		(integer && !Number.isSafeInteger(value))
	) {
		throw new Error(`health_write_${field}_invalid`)
	}
	return value
}

function hasInvalidTextControl(value: string): boolean {
	for (const character of value) {
		const code = character.charCodeAt(0)
		if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) return true
	}
	return false
}

function optionalText(value: unknown, field: string, max = MAX_TEXT): string | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "string") throw new Error(`health_write_${field}_invalid`)
	const clean = value.trim()
	if (!clean || clean.length > max || hasInvalidTextControl(clean)) {
		throw new Error(`health_write_${field}_invalid`)
	}
	return clean
}

function enumValue(value: unknown, field: string, allowed: Set<string>): string {
	if (typeof value !== "string" || !allowed.has(value)) throw new Error(`health_write_${field}_invalid`)
	return value
}

function scalar(values: Record<string, unknown>, field: string, min: number, max: number, integer = false) {
	exactFields(values, [field], "health_write_values_invalid")
	return { [field]: finite(values[field], field, min, max, integer) }
}

function normalizedValues(type: PhoneHealthRecordType, raw: unknown, startTime: number, endTime: number) {
	const values = requiredObject(raw, "health_write_values_invalid")
	switch (type) {
		case "steps":
			return scalar(values, "count", 1, 1_000_000, true)
		case "distance":
			return scalar(values, "meters", 0, 1_000_000)
		case "active_calories_burned":
		case "total_calories_burned":
			return scalar(values, "kilocalories", 0, 1_000_000)
		case "floors_climbed":
			return scalar(values, "floors", 0, 1_000_000)
		case "exercise_session": {
			exactFields(values, ["exerciseType", "title", "notes"], "health_write_values_invalid")
			const title = optionalText(values.title, "title", 500)
			const notes = optionalText(values.notes, "notes")
			return {
				exerciseType: enumValue(values.exerciseType, "exercise_type", EXERCISE_TYPES),
				...(title ? { title } : {}),
				...(notes ? { notes } : {}),
			}
		}
		case "sleep_session": {
			exactFields(values, ["title", "notes", "stages"], "health_write_values_invalid")
			if (!Array.isArray(values.stages) || values.stages.length > 200)
				throw new Error("health_write_stages_invalid")
			let priorEnd = startTime
			const stages = values.stages.map((stageValue) => {
				const stage = requiredObject(stageValue, "health_write_stage_invalid")
				exactFields(stage, ["startTime", "endTime", "stage"], "health_write_stage_invalid")
				const start = finite(stage.startTime, "stage_start_time", startTime, endTime, true)
				const end = finite(stage.endTime, "stage_end_time", start, endTime, true)
				if (start < priorEnd) throw new Error("health_write_stages_overlap")
				priorEnd = end
				return { startTime: start, endTime: end, stage: enumValue(stage.stage, "sleep_stage", SLEEP_STAGES) }
			})
			const title = optionalText(values.title, "title", 500)
			const notes = optionalText(values.notes, "notes")
			return {
				...(title ? { title } : {}),
				...(notes ? { notes } : {}),
				stages,
			}
		}
		case "heart_rate": {
			exactFields(values, ["samples"], "health_write_values_invalid")
			if (!Array.isArray(values.samples) || values.samples.length === 0 || values.samples.length > 20_000) {
				throw new Error("health_write_samples_invalid")
			}
			let priorTime = startTime - 1
			return {
				samples: values.samples.map((sampleValue) => {
					const sample = requiredObject(sampleValue, "health_write_sample_invalid")
					exactFields(sample, ["time", "beatsPerMinute"], "health_write_sample_invalid")
					const time = finite(sample.time, "sample_time", startTime, endTime, true)
					if (time <= priorTime) throw new Error("health_write_samples_not_ordered")
					priorTime = time
					return { time, beatsPerMinute: finite(sample.beatsPerMinute, "beats_per_minute", 1, 300, true) }
				}),
			}
		}
		case "resting_heart_rate":
			return scalar(values, "beatsPerMinute", 1, 300, true)
		case "blood_pressure":
			exactFields(
				values,
				["systolicMmHg", "diastolicMmHg", "bodyPosition", "measurementLocation"],
				"health_write_values_invalid",
			)
			return {
				systolicMmHg: finite(values.systolicMmHg, "systolic", 20, 200),
				diastolicMmHg: finite(values.diastolicMmHg, "diastolic", 10, 180),
				bodyPosition: enumValue(values.bodyPosition ?? "unknown", "body_position", BODY_POSITIONS),
				measurementLocation: enumValue(
					values.measurementLocation ?? "unknown",
					"measurement_location",
					BLOOD_PRESSURE_LOCATIONS,
				),
			}
		case "blood_glucose":
			exactFields(
				values,
				["millimolesPerLiter", "specimenSource", "mealType", "relationToMeal"],
				"health_write_values_invalid",
			)
			return {
				millimolesPerLiter: finite(values.millimolesPerLiter, "blood_glucose", 0, 50),
				specimenSource: enumValue(values.specimenSource ?? "unknown", "specimen_source", SPECIMEN_SOURCES),
				mealType: enumValue(values.mealType ?? "unknown", "meal_type", MEAL_TYPES),
				relationToMeal: enumValue(values.relationToMeal ?? "unknown", "relation_to_meal", RELATIONS_TO_MEAL),
			}
		case "oxygen_saturation":
			return scalar(values, "percentage", 0, 100)
		case "respiratory_rate":
			return scalar(values, "breathsPerMinute", 0, 1_000)
		case "body_temperature":
		case "basal_body_temperature":
			exactFields(values, ["celsius", "measurementLocation"], "health_write_values_invalid")
			return {
				celsius: finite(values.celsius, "temperature", 0, 100),
				measurementLocation: enumValue(
					values.measurementLocation ?? "unknown",
					"measurement_location",
					TEMPERATURE_LOCATIONS,
				),
			}
		case "weight":
		case "lean_body_mass":
		case "bone_mass":
			return scalar(values, "kilograms", 0, 1_000)
		case "height":
			return scalar(values, "meters", 0, 3)
		case "body_fat":
			return scalar(values, "percentage", 0, 100)
		case "basal_metabolic_rate":
			return scalar(values, "watts", 0, 484.259259)
		case "nutrition": {
			exactFields(
				values,
				["name", "mealType", "energyKilocalories", "energyFromFatKilocalories", "nutrientsGrams"],
				"health_write_values_invalid",
			)
			const nutrients = requiredObject(values.nutrientsGrams ?? {}, "health_write_nutrients_invalid")
			if (Object.keys(nutrients).some((key) => !NUTRIENTS.has(key)))
				throw new Error("health_write_nutrient_invalid")
			const name = optionalText(values.name, "name", 500)
			return {
				...(name ? { name } : {}),
				mealType: enumValue(values.mealType ?? "unknown", "meal_type", MEAL_TYPES),
				...(values.energyKilocalories === undefined
					? {}
					: { energyKilocalories: finite(values.energyKilocalories, "energy", 0, 100_000) }),
				...(values.energyFromFatKilocalories === undefined
					? {}
					: {
							energyFromFatKilocalories: finite(
								values.energyFromFatKilocalories,
								"energy_from_fat",
								0,
								100_000,
							),
						}),
				nutrientsGrams: Object.fromEntries(
					Object.entries(nutrients).map(([key, value]) => [
						key,
						finite(value, `nutrient_${key}`, 0, MACRONUTRIENTS.has(key) ? 100_000 : 100),
					]),
				),
			}
		}
		case "hydration":
			return scalar(values, "liters", 0, 100)
		case "menstruation_flow":
			exactFields(values, ["flow"], "health_write_values_invalid")
			return { flow: enumValue(values.flow, "menstruation_flow", MENSTRUATION_FLOWS) }
		case "menstruation_period":
		case "intermenstrual_bleeding":
			exactFields(values, [], "health_write_values_invalid")
			return {}
		case "cervical_mucus":
			exactFields(values, ["appearance", "sensation"], "health_write_values_invalid")
			return {
				appearance: enumValue(values.appearance, "cervical_mucus_appearance", CERVICAL_MUCUS_APPEARANCES),
				sensation: enumValue(values.sensation, "cervical_mucus_sensation", CERVICAL_MUCUS_SENSATIONS),
			}
		case "ovulation_test":
			exactFields(values, ["result"], "health_write_values_invalid")
			return { result: enumValue(values.result, "ovulation_result", OVULATION_RESULTS) }
		case "sexual_activity":
			exactFields(values, ["protection"], "health_write_values_invalid")
			return {
				protection: enumValue(values.protection ?? "unknown", "protection", SEXUAL_ACTIVITY_PROTECTION),
			}
	}
}

export function normalizePhoneHealthWrite(request: PhoneHealthWriteRequest, now = Date.now()): Record<string, unknown> {
	const definition = phoneHealthRecordDefinition(request.recordType)
	if (!definition) throw new Error("health_write_record_type_invalid")
	let time: number | undefined
	let startTime: number
	let endTime: number
	if (definition.temporal === "instant") {
		if (
			!Number.isSafeInteger(request.time) ||
			request.time! <= 0 ||
			request.startTime !== undefined ||
			request.endTime !== undefined
		) {
			throw new Error("health_write_time_invalid")
		}
		time = request.time
		startTime = time!
		endTime = time!
	} else {
		if (
			request.time !== undefined ||
			!Number.isSafeInteger(request.startTime) ||
			!Number.isSafeInteger(request.endTime) ||
			request.startTime! <= 0 ||
			(definition.temporal === "interval"
				? request.endTime! <= request.startTime!
				: request.endTime! < request.startTime!)
		) {
			throw new Error("health_write_time_range_invalid")
		}
		startTime = request.startTime!
		endTime = request.endTime!
		if (definition.id === "menstruation_period" && endTime - startTime > 31 * 24 * 60 * 60_000) {
			throw new Error("health_write_time_range_invalid")
		}
	}
	if (endTime > now + MAX_CLOCK_SKEW_MS) throw new Error("health_write_time_future")
	return {
		record_type: definition.id,
		...(time === undefined ? { start_time: startTime, end_time: endTime } : { time }),
		values: normalizedValues(definition.id as PhoneHealthRecordType, request.values, startTime, endTime),
	}
}
