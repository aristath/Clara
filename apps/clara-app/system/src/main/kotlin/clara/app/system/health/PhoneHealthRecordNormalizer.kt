package clara.app.system.health

import androidx.health.connect.client.records.ActiveCaloriesBurnedRecord
import androidx.health.connect.client.records.BasalBodyTemperatureRecord
import androidx.health.connect.client.records.BasalMetabolicRateRecord
import androidx.health.connect.client.records.BloodGlucoseRecord
import androidx.health.connect.client.records.BloodPressureRecord
import androidx.health.connect.client.records.BodyFatRecord
import androidx.health.connect.client.records.BodyTemperatureMeasurementLocation
import androidx.health.connect.client.records.BodyTemperatureRecord
import androidx.health.connect.client.records.BoneMassRecord
import androidx.health.connect.client.records.CervicalMucusRecord
import androidx.health.connect.client.records.DistanceRecord
import androidx.health.connect.client.records.ExerciseSessionRecord
import androidx.health.connect.client.records.FloorsClimbedRecord
import androidx.health.connect.client.records.HeartRateRecord
import androidx.health.connect.client.records.HeightRecord
import androidx.health.connect.client.records.HydrationRecord
import androidx.health.connect.client.records.IntermenstrualBleedingRecord
import androidx.health.connect.client.records.LeanBodyMassRecord
import androidx.health.connect.client.records.MealType
import androidx.health.connect.client.records.MenstruationFlowRecord
import androidx.health.connect.client.records.MenstruationPeriodRecord
import androidx.health.connect.client.records.NutritionRecord
import androidx.health.connect.client.records.OvulationTestRecord
import androidx.health.connect.client.records.OxygenSaturationRecord
import androidx.health.connect.client.records.Record
import androidx.health.connect.client.records.RespiratoryRateRecord
import androidx.health.connect.client.records.RestingHeartRateRecord
import androidx.health.connect.client.records.SexualActivityRecord
import androidx.health.connect.client.records.SleepSessionRecord
import androidx.health.connect.client.records.StepsRecord
import androidx.health.connect.client.records.TotalCaloriesBurnedRecord
import androidx.health.connect.client.records.WeightRecord
import androidx.health.connect.client.records.metadata.Device
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneOffset

internal fun normalizePhoneHealthRecord(
	record: Record,
	observedAt: Long,
): JsonObject {
	require(observedAt > 0) { "Health observation time is invalid" }
	val definition = requireNotNull(PhoneHealthCatalog.get(record)) { "Unsupported Health Connect record class: ${record::class}" }
	val metadata = record.metadata
	require(metadata.id.isNotBlank()) { "Health Connect record ID is missing" }
	require(metadata.dataOrigin.packageName.isNotBlank()) { "Health Connect data origin is missing" }
	val content = phoneHealthContent(record)
	return buildJsonObject {
		put("schemaVersion", 1)
		put("recordId", metadata.id)
		put("recordType", definition.id)
		put("dataOriginPackage", metadata.dataOrigin.packageName)
		put("clientRecordId", metadata.clientRecordId?.let(::JsonPrimitive) ?: JsonNull)
		put("clientRecordVersion", metadata.clientRecordVersion)
		put("recordingMethod", metadata.recordingMethod)
		put("lastModifiedAt", metadata.lastModifiedTime.toEpochMilli().takeIf { it > 0 } ?: observedAt)
		put("observedAt", observedAt)
		content.time?.let {
			put("time", it.toEpochMilli())
			put("zoneOffsetSeconds", content.zoneOffset?.totalSeconds?.let(::JsonPrimitive) ?: JsonNull)
		}
		content.startTime?.let {
			put("startTime", it.toEpochMilli())
			put("endTime", requireNotNull(content.endTime).toEpochMilli())
			put("startZoneOffsetSeconds", content.startZoneOffset?.totalSeconds?.let(::JsonPrimitive) ?: JsonNull)
			put("endZoneOffsetSeconds", content.endZoneOffset?.totalSeconds?.let(::JsonPrimitive) ?: JsonNull)
		}
		metadata.device?.let { put("device", it.toPayload()) }
		put("values", content.values)
	}
}

@Suppress("RestrictedApi")
private fun phoneHealthContent(record: Record): PhoneHealthContent =
	when (record) {
		is StepsRecord -> record.interval(buildJsonObject { put("count", record.count) })
		is DistanceRecord -> record.interval(buildJsonObject { put("meters", record.distance.inMeters) })
		is ActiveCaloriesBurnedRecord -> record.interval(buildJsonObject { put("kilocalories", record.energy.inKilocalories) })
		is TotalCaloriesBurnedRecord -> record.interval(buildJsonObject { put("kilocalories", record.energy.inKilocalories) })
		is FloorsClimbedRecord -> record.interval(buildJsonObject { put("floors", record.floors) })
		is ExerciseSessionRecord ->
			record.interval(
				buildJsonObject {
					put("exerciseType", exerciseType(record.exerciseType))
					record.title?.trim()?.takeIf(String::isNotEmpty)?.let { put("title", it) }
					record.notes?.trim()?.takeIf(String::isNotEmpty)?.let { put("notes", it) }
				},
			)
		is SleepSessionRecord ->
			record.interval(
				buildJsonObject {
					record.title?.trim()?.takeIf(String::isNotEmpty)?.let { put("title", it) }
					record.notes?.trim()?.takeIf(String::isNotEmpty)?.let { put("notes", it) }
					put(
						"stages",
						JsonArray(
							record.stages.map { stage ->
								buildJsonObject {
									put("startTime", stage.startTime.toEpochMilli())
									put("endTime", stage.endTime.toEpochMilli())
									put("stage", SleepSessionRecord.STAGE_TYPE_INT_TO_STRING_MAP[stage.stage] ?: "unknown")
								}
							},
						),
					)
				},
			)
		is HeartRateRecord ->
			record.interval(
				buildJsonObject {
					put(
						"samples",
						JsonArray(
							record.samples.map { sample ->
								buildJsonObject {
									put("time", sample.time.toEpochMilli())
									put("beatsPerMinute", sample.beatsPerMinute)
								}
							},
						),
					)
				},
			)
		is RestingHeartRateRecord -> record.instant(buildJsonObject { put("beatsPerMinute", record.beatsPerMinute) })
		is BloodPressureRecord ->
			record.instant(
				buildJsonObject {
					put("systolicMmHg", record.systolic.inMillimetersOfMercury)
					put("diastolicMmHg", record.diastolic.inMillimetersOfMercury)
					put("bodyPosition", bloodPressurePosition(record.bodyPosition))
					put("measurementLocation", bloodPressureLocation(record.measurementLocation))
				},
			)
		is BloodGlucoseRecord ->
			record.instant(
				buildJsonObject {
					put("millimolesPerLiter", record.level.inMillimolesPerLiter)
					put("specimenSource", bloodGlucoseSpecimen(record.specimenSource))
					put("mealType", mealType(record.mealType))
					put("relationToMeal", bloodGlucoseMealRelation(record.relationToMeal))
				},
			)
		is OxygenSaturationRecord -> record.instant(buildJsonObject { put("percentage", record.percentage.value) })
		is RespiratoryRateRecord -> record.instant(buildJsonObject { put("breathsPerMinute", record.rate) })
		is BodyTemperatureRecord ->
			record.instant(
				buildJsonObject {
					put("celsius", record.temperature.inCelsius)
					put("measurementLocation", temperatureLocation(record.measurementLocation))
				},
			)
		is WeightRecord -> record.instant(buildJsonObject { put("kilograms", record.weight.inKilograms) })
		is HeightRecord -> record.instant(buildJsonObject { put("meters", record.height.inMeters) })
		is BodyFatRecord -> record.instant(buildJsonObject { put("percentage", record.percentage.value) })
		is LeanBodyMassRecord -> record.instant(buildJsonObject { put("kilograms", record.mass.inKilograms) })
		is BoneMassRecord -> record.instant(buildJsonObject { put("kilograms", record.mass.inKilograms) })
		is BasalMetabolicRateRecord -> record.instant(buildJsonObject { put("watts", record.basalMetabolicRate.inWatts) })
		is NutritionRecord -> record.interval(record.nutritionValues())
		is HydrationRecord -> record.interval(buildJsonObject { put("liters", record.volume.inLiters) })
		is MenstruationFlowRecord ->
			record.instant(buildJsonObject { put("flow", MenstruationFlowRecord.FLOW_TYPE_INT_TO_STRING_MAP[record.flow] ?: "unknown") })
		is MenstruationPeriodRecord -> record.interval(JsonObject(emptyMap()))
		is CervicalMucusRecord ->
			record.instant(
				buildJsonObject {
					put("appearance", cervicalAppearance(record.appearance))
					put("sensation", CervicalMucusRecord.SENSATION_INT_TO_STRING_MAP[record.sensation] ?: "unknown")
				},
			)
		is OvulationTestRecord ->
			record.instant(buildJsonObject { put("result", OvulationTestRecord.RESULT_INT_TO_STRING_MAP[record.result] ?: "inconclusive") })
		is SexualActivityRecord ->
			record.instant(
				buildJsonObject {
					put("protection", SexualActivityRecord.PROTECTION_USED_INT_TO_STRING_MAP[record.protectionUsed] ?: "unknown")
				},
			)
		is BasalBodyTemperatureRecord ->
			record.instant(
				buildJsonObject {
					put("celsius", record.temperature.inCelsius)
					put("measurementLocation", temperatureLocation(record.measurementLocation))
				},
			)
		is IntermenstrualBleedingRecord -> record.instant(JsonObject(emptyMap()))
		else -> error("Unsupported Health Connect record class: ${record::class}")
	}

internal fun phoneHealthValues(record: Record): JsonObject = phoneHealthContent(record).values

private data class PhoneHealthContent(
	val time: Instant? = null,
	val zoneOffset: ZoneOffset? = null,
	val startTime: Instant? = null,
	val startZoneOffset: ZoneOffset? = null,
	val endTime: Instant? = null,
	val endZoneOffset: ZoneOffset? = null,
	val values: JsonObject,
)

private fun StepsRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun DistanceRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun ActiveCaloriesBurnedRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun TotalCaloriesBurnedRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun FloorsClimbedRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun ExerciseSessionRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun SleepSessionRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun HeartRateRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun NutritionRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun HydrationRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)
private fun MenstruationPeriodRecord.interval(values: JsonObject) = PhoneHealthContent(startTime = startTime, startZoneOffset = startZoneOffset, endTime = endTime, endZoneOffset = endZoneOffset, values = values)

private fun RestingHeartRateRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BloodPressureRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BloodGlucoseRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun OxygenSaturationRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun RespiratoryRateRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BodyTemperatureRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun WeightRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun HeightRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BodyFatRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun LeanBodyMassRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BoneMassRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BasalMetabolicRateRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun MenstruationFlowRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun CervicalMucusRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun OvulationTestRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun SexualActivityRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun BasalBodyTemperatureRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)
private fun IntermenstrualBleedingRecord.instant(values: JsonObject) = PhoneHealthContent(time = time, zoneOffset = zoneOffset, values = values)

private fun Device.toPayload(): JsonObject =
	buildJsonObject {
		manufacturer?.trim()?.takeIf(String::isNotEmpty)?.let { put("manufacturer", it) }
		model?.trim()?.takeIf(String::isNotEmpty)?.let { put("model", it) }
		put("type", type)
	}

private fun NutritionRecord.nutritionValues(): JsonObject =
	buildJsonObject {
		name?.trim()?.takeIf(String::isNotEmpty)?.let { put("name", it) }
		put("mealType", mealType(mealType))
		energy?.let { put("energyKilocalories", it.inKilocalories) }
		energyFromFat?.let { put("energyFromFatKilocalories", it.inKilocalories) }
		put(
			"nutrientsGrams",
			buildJsonObject {
				val nutrients =
					listOf(
						"biotin" to biotin,
						"protein" to protein,
						"totalCarbohydrate" to totalCarbohydrate,
						"totalFat" to totalFat,
						"saturatedFat" to saturatedFat,
						"unsaturatedFat" to unsaturatedFat,
						"monounsaturatedFat" to monounsaturatedFat,
						"polyunsaturatedFat" to polyunsaturatedFat,
						"transFat" to transFat,
						"sugar" to sugar,
						"dietaryFiber" to dietaryFiber,
						"sodium" to sodium,
						"calcium" to calcium,
						"chloride" to chloride,
						"chromium" to chromium,
						"copper" to copper,
						"iron" to iron,
						"magnesium" to magnesium,
						"manganese" to manganese,
						"phosphorus" to phosphorus,
						"potassium" to potassium,
						"selenium" to selenium,
						"zinc" to zinc,
						"caffeine" to caffeine,
						"cholesterol" to cholesterol,
						"vitaminA" to vitaminA,
						"vitaminB6" to vitaminB6,
						"vitaminB12" to vitaminB12,
						"vitaminC" to vitaminC,
						"vitaminD" to vitaminD,
						"vitaminE" to vitaminE,
						"vitaminK" to vitaminK,
						"thiamin" to thiamin,
						"riboflavin" to riboflavin,
						"niacin" to niacin,
						"folate" to folate,
						"folicAcid" to folicAcid,
						"iodine" to iodine,
						"molybdenum" to molybdenum,
						"pantothenicAcid" to pantothenicAcid,
					)
				for ((name, mass) in nutrients) mass?.let { put(name, it.inGrams) }
			},
		)
	}

private fun mealType(value: Int): String =
	when (value) {
		MealType.MEAL_TYPE_BREAKFAST -> "breakfast"
		MealType.MEAL_TYPE_LUNCH -> "lunch"
		MealType.MEAL_TYPE_DINNER -> "dinner"
		MealType.MEAL_TYPE_SNACK -> "snack"
		else -> "unknown"
	}

@Suppress("RestrictedApi")
private fun exerciseType(value: Int): String =
	when (value) {
		ExerciseSessionRecord.EXERCISE_TYPE_PARAGLIDING -> "paragliding"
		ExerciseSessionRecord.EXERCISE_TYPE_OTHER_WORKOUT -> "other_workout"
		else -> ExerciseSessionRecord.EXERCISE_TYPE_INT_TO_STRING_MAP[value] ?: "other_workout"
	}

@Suppress("RestrictedApi")
private fun cervicalAppearance(value: Int): String =
	when (value) {
		CervicalMucusRecord.APPEARANCE_EGG_WHITE -> "egg_white"
		else -> CervicalMucusRecord.APPEARANCE_INT_TO_STRING_MAP[value] ?: "unknown"
	}

private fun bloodPressurePosition(value: Int): String =
	when (value) {
		BloodPressureRecord.BODY_POSITION_STANDING_UP -> "standing"
		BloodPressureRecord.BODY_POSITION_SITTING_DOWN -> "sitting"
		BloodPressureRecord.BODY_POSITION_LYING_DOWN -> "lying_down"
		BloodPressureRecord.BODY_POSITION_RECLINING -> "reclining"
		else -> "unknown"
	}

private fun bloodPressureLocation(value: Int): String =
	when (value) {
		BloodPressureRecord.MEASUREMENT_LOCATION_LEFT_WRIST -> "left_wrist"
		BloodPressureRecord.MEASUREMENT_LOCATION_RIGHT_WRIST -> "right_wrist"
		BloodPressureRecord.MEASUREMENT_LOCATION_LEFT_UPPER_ARM -> "left_upper_arm"
		BloodPressureRecord.MEASUREMENT_LOCATION_RIGHT_UPPER_ARM -> "right_upper_arm"
		else -> "unknown"
	}

private fun bloodGlucoseSpecimen(value: Int): String =
	when (value) {
		BloodGlucoseRecord.SPECIMEN_SOURCE_INTERSTITIAL_FLUID -> "interstitial_fluid"
		BloodGlucoseRecord.SPECIMEN_SOURCE_CAPILLARY_BLOOD -> "capillary_blood"
		BloodGlucoseRecord.SPECIMEN_SOURCE_PLASMA -> "plasma"
		BloodGlucoseRecord.SPECIMEN_SOURCE_SERUM -> "serum"
		BloodGlucoseRecord.SPECIMEN_SOURCE_TEARS -> "tears"
		BloodGlucoseRecord.SPECIMEN_SOURCE_WHOLE_BLOOD -> "whole_blood"
		else -> "unknown"
	}

private fun bloodGlucoseMealRelation(value: Int): String =
	when (value) {
		BloodGlucoseRecord.RELATION_TO_MEAL_BEFORE_MEAL -> "before_meal"
		BloodGlucoseRecord.RELATION_TO_MEAL_AFTER_MEAL -> "after_meal"
		BloodGlucoseRecord.RELATION_TO_MEAL_FASTING -> "fasting"
		BloodGlucoseRecord.RELATION_TO_MEAL_GENERAL -> "general"
		else -> "unknown"
	}

private fun temperatureLocation(value: Int): String =
	when (value) {
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_ARMPIT -> "armpit"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_FINGER -> "finger"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_FOREHEAD -> "forehead"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_MOUTH -> "mouth"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_RECTUM -> "rectum"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_TEMPORAL_ARTERY -> "temporal_artery"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_TOE -> "toe"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_EAR -> "ear"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_WRIST -> "wrist"
		BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_VAGINA -> "vagina"
		else -> "unknown"
	}
