export const PHONE_HEALTH_CATEGORIES = [
	"activity",
	"exercise",
	"sleep",
	"vitals",
	"body_measurements",
	"nutrition",
	"reproductive",
] as const

export type PhoneHealthCategory = (typeof PHONE_HEALTH_CATEGORIES)[number]
export type PhoneHealthTemporalKind = "instant" | "interval" | "series"

export interface PhoneHealthRecordDefinition {
	id: string
	category: PhoneHealthCategory
	temporal: PhoneHealthTemporalKind
	label: string
}

/**
 * Stable Health Connect 1.1 record types Clara can faithfully normalize.
 * Experimental medical-record APIs and feature-flagged alpha records are
 * deliberately excluded from the production contract.
 */
export const PHONE_HEALTH_RECORDS = [
	{ id: "steps", category: "activity", temporal: "interval", label: "Steps" },
	{ id: "distance", category: "activity", temporal: "interval", label: "Distance" },
	{ id: "active_calories_burned", category: "activity", temporal: "interval", label: "Active calories" },
	{ id: "total_calories_burned", category: "activity", temporal: "interval", label: "Total calories" },
	{ id: "floors_climbed", category: "activity", temporal: "interval", label: "Floors climbed" },
	{ id: "exercise_session", category: "exercise", temporal: "interval", label: "Exercise sessions" },
	{ id: "sleep_session", category: "sleep", temporal: "interval", label: "Sleep sessions" },
	{ id: "heart_rate", category: "vitals", temporal: "series", label: "Heart rate" },
	{ id: "resting_heart_rate", category: "vitals", temporal: "instant", label: "Resting heart rate" },
	{ id: "blood_pressure", category: "vitals", temporal: "instant", label: "Blood pressure" },
	{ id: "blood_glucose", category: "vitals", temporal: "instant", label: "Blood glucose" },
	{ id: "oxygen_saturation", category: "vitals", temporal: "instant", label: "Oxygen saturation" },
	{ id: "respiratory_rate", category: "vitals", temporal: "instant", label: "Respiratory rate" },
	{ id: "body_temperature", category: "vitals", temporal: "instant", label: "Body temperature" },
	{ id: "weight", category: "body_measurements", temporal: "instant", label: "Weight" },
	{ id: "height", category: "body_measurements", temporal: "instant", label: "Height" },
	{ id: "body_fat", category: "body_measurements", temporal: "instant", label: "Body fat" },
	{ id: "lean_body_mass", category: "body_measurements", temporal: "instant", label: "Lean body mass" },
	{ id: "bone_mass", category: "body_measurements", temporal: "instant", label: "Bone mass" },
	{ id: "basal_metabolic_rate", category: "body_measurements", temporal: "instant", label: "Basal metabolic rate" },
	{ id: "nutrition", category: "nutrition", temporal: "interval", label: "Nutrition" },
	{ id: "hydration", category: "nutrition", temporal: "interval", label: "Hydration" },
	{ id: "menstruation_flow", category: "reproductive", temporal: "instant", label: "Menstruation flow" },
	{ id: "menstruation_period", category: "reproductive", temporal: "interval", label: "Menstruation periods" },
	{ id: "cervical_mucus", category: "reproductive", temporal: "instant", label: "Cervical mucus" },
	{ id: "ovulation_test", category: "reproductive", temporal: "instant", label: "Ovulation tests" },
	{ id: "sexual_activity", category: "reproductive", temporal: "instant", label: "Sexual activity" },
	{ id: "basal_body_temperature", category: "reproductive", temporal: "instant", label: "Basal body temperature" },
	{ id: "intermenstrual_bleeding", category: "reproductive", temporal: "instant", label: "Intermenstrual bleeding" },
] as const satisfies readonly PhoneHealthRecordDefinition[]

export type PhoneHealthRecordType = (typeof PHONE_HEALTH_RECORDS)[number]["id"]

const BY_ID = new Map(PHONE_HEALTH_RECORDS.map((record) => [record.id, record] as const))

export function phoneHealthRecordDefinition(value: unknown): PhoneHealthRecordDefinition | null {
	return typeof value === "string" ? (BY_ID.get(value as PhoneHealthRecordType) ?? null) : null
}

export const PHONE_HEALTH_HISTORY_DAYS = [7, 30, 90, 365, 3650] as const
