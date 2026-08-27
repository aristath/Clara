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
import androidx.health.connect.client.records.metadata.Metadata
import androidx.health.connect.client.units.celsius
import androidx.health.connect.client.units.BloodGlucose
import androidx.health.connect.client.units.grams
import androidx.health.connect.client.units.kilocalories
import androidx.health.connect.client.units.kilograms
import androidx.health.connect.client.units.liters
import androidx.health.connect.client.units.meters
import androidx.health.connect.client.units.millimetersOfMercury
import androidx.health.connect.client.units.percent
import androidx.health.connect.client.units.watts
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset

data class PhoneHealthWriteRequest(
	val recordType: String,
	val time: Long?,
	val startTime: Long?,
	val endTime: Long?,
	val values: JsonObject,
)

/**
 * Parses the signed Core command into the exact canonical Health Connect shape.
 * Validation is deliberately repeated on-device: a paired Core is authoritative
 * for requests, but it is not allowed to bypass Android's local health policy.
 */
fun parsePhoneHealthWrite(
	row: JsonObject,
	now: Long = System.currentTimeMillis(),
): PhoneHealthWriteRequest? =
	runCatching {
		val type = row.text("record_type")
		val definition = PhoneHealthCatalog.require(type)
		val values = row["values"] as? JsonObject ?: error("Health values are invalid")
		val time: Long?
		val start: Long?
		val end: Long?
		when (definition.temporal) {
			PhoneHealthTemporalKind.INSTANT -> {
				time = row.positiveLong("time")
				check("start_time" !in row && "end_time" !in row)
				start = null
				end = null
			}
			PhoneHealthTemporalKind.INTERVAL,
			PhoneHealthTemporalKind.SERIES,
			-> {
				check("time" !in row)
				time = null
				start = row.positiveLong("start_time")
				end = row.positiveLong("end_time")
				if (definition.temporal == PhoneHealthTemporalKind.INTERVAL) check(end > start) else check(end >= start)
				if (type == "menstruation_period") check(Duration.ofMillis(end - start) <= Duration.ofDays(31))
			}
		}
		check((time ?: end!!) <= now + MAX_CLOCK_SKEW_MS)
		PhoneHealthWriteRequest(type, time, start, end, values).also(::validateValues)
	}.getOrNull()

/** Produces one idempotently addressable Health Connect record from a validated command. */
@Suppress("RestrictedApi")
fun buildPhoneHealthRecord(
	request: PhoneHealthWriteRequest,
	clientRecordId: String,
): Record {
	require(clientRecordId.isNotBlank() && clientRecordId.length <= 256)
	validateValues(request)
	val metadata = Metadata.manualEntry(clientRecordId = clientRecordId, clientRecordVersion = 0)
	val values = request.values
	val time = request.time?.let(Instant::ofEpochMilli)
	val start = request.startTime?.let(Instant::ofEpochMilli)
	val end = request.endTime?.let(Instant::ofEpochMilli)
	val zone = ZoneId.systemDefault()
	fun offset(at: Instant): ZoneOffset = zone.rules.getOffset(at)
	fun instant(): Instant = checkNotNull(time)
	fun intervalStart(): Instant = checkNotNull(start)
	fun intervalEnd(): Instant = checkNotNull(end)

	return when (request.recordType) {
		"steps" -> StepsRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.long("count"), metadata)
		"distance" -> DistanceRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.number("meters").meters, metadata)
		"active_calories_burned" -> ActiveCaloriesBurnedRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.number("kilocalories").kilocalories, metadata)
		"total_calories_burned" -> TotalCaloriesBurnedRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.number("kilocalories").kilocalories, metadata)
		"floors_climbed" -> FloorsClimbedRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.number("floors"), metadata)
		"exercise_session" ->
			ExerciseSessionRecord(
				startTime = intervalStart(),
				startZoneOffset = offset(intervalStart()),
				endTime = intervalEnd(),
				endZoneOffset = offset(intervalEnd()),
				metadata = metadata,
				exerciseType = exerciseType(values.text("exerciseType")),
				title = values.optionalText("title"),
				notes = values.optionalText("notes"),
			)
		"sleep_session" ->
			SleepSessionRecord(
				startTime = intervalStart(),
				startZoneOffset = offset(intervalStart()),
				endTime = intervalEnd(),
				endZoneOffset = offset(intervalEnd()),
				metadata = metadata,
				title = values.optionalText("title"),
				notes = values.optionalText("notes"),
				stages =
					values.array("stages").map { item ->
						val stage = item.jsonObject
						SleepSessionRecord.Stage(
							Instant.ofEpochMilli(stage.long("startTime")),
							Instant.ofEpochMilli(stage.long("endTime")),
							sleepStage(stage.text("stage")),
						)
					},
			)
		"heart_rate" ->
			HeartRateRecord(
				startTime = intervalStart(),
				startZoneOffset = offset(intervalStart()),
				endTime = intervalEnd(),
				endZoneOffset = offset(intervalEnd()),
				samples =
					values.array("samples").map { item ->
						val sample = item.jsonObject
						HeartRateRecord.Sample(Instant.ofEpochMilli(sample.long("time")), sample.long("beatsPerMinute"))
					},
				metadata = metadata,
			)
		"resting_heart_rate" -> RestingHeartRateRecord(instant(), offset(instant()), values.long("beatsPerMinute"), metadata)
		"blood_pressure" ->
			BloodPressureRecord(
				time = instant(),
				zoneOffset = offset(instant()),
				metadata = metadata,
				systolic = values.number("systolicMmHg").millimetersOfMercury,
				diastolic = values.number("diastolicMmHg").millimetersOfMercury,
				bodyPosition = bloodPressurePosition(values.text("bodyPosition")),
				measurementLocation = bloodPressureLocation(values.text("measurementLocation")),
			)
		"blood_glucose" ->
			BloodGlucoseRecord(
				time = instant(),
				zoneOffset = offset(instant()),
				metadata = metadata,
				level = BloodGlucose.millimolesPerLiter(values.number("millimolesPerLiter")),
				specimenSource = bloodGlucoseSpecimen(values.text("specimenSource")),
				mealType = mealType(values.text("mealType")),
				relationToMeal = relationToMeal(values.text("relationToMeal")),
			)
		"oxygen_saturation" -> OxygenSaturationRecord(instant(), offset(instant()), values.number("percentage").percent, metadata)
		"respiratory_rate" -> RespiratoryRateRecord(instant(), offset(instant()), values.number("breathsPerMinute"), metadata)
		"body_temperature" -> BodyTemperatureRecord(instant(), offset(instant()), metadata, values.number("celsius").celsius, temperatureLocation(values.text("measurementLocation")))
		"basal_body_temperature" -> BasalBodyTemperatureRecord(instant(), offset(instant()), metadata, values.number("celsius").celsius, temperatureLocation(values.text("measurementLocation")))
		"weight" -> WeightRecord(instant(), offset(instant()), values.number("kilograms").kilograms, metadata)
		"height" -> HeightRecord(instant(), offset(instant()), values.number("meters").meters, metadata)
		"body_fat" -> BodyFatRecord(instant(), offset(instant()), values.number("percentage").percent, metadata)
		"lean_body_mass" -> LeanBodyMassRecord(instant(), offset(instant()), values.number("kilograms").kilograms, metadata)
		"bone_mass" -> BoneMassRecord(instant(), offset(instant()), values.number("kilograms").kilograms, metadata)
		"basal_metabolic_rate" -> BasalMetabolicRateRecord(instant(), offset(instant()), values.number("watts").watts, metadata)
		"nutrition" -> nutritionRecord(request, metadata, offset(intervalStart()), offset(intervalEnd()))
		"hydration" -> HydrationRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), values.number("liters").liters, metadata)
		"menstruation_flow" -> MenstruationFlowRecord(instant(), offset(instant()), metadata, menstruationFlow(values.text("flow")))
		"menstruation_period" -> MenstruationPeriodRecord(intervalStart(), offset(intervalStart()), intervalEnd(), offset(intervalEnd()), metadata)
		"intermenstrual_bleeding" -> IntermenstrualBleedingRecord(instant(), offset(instant()), metadata)
		"cervical_mucus" -> CervicalMucusRecord(instant(), offset(instant()), metadata, cervicalAppearance(values.text("appearance")), cervicalSensation(values.text("sensation")))
		"ovulation_test" -> OvulationTestRecord(instant(), offset(instant()), ovulationResult(values.text("result")), metadata)
		"sexual_activity" -> SexualActivityRecord(instant(), offset(instant()), metadata, protection(values.text("protection")))
		else -> error("Unsupported Health Connect record type")
	}
}

private fun validateValues(request: PhoneHealthWriteRequest) {
	val values = request.values
	when (request.recordType) {
		"steps" -> values.scalar("count", 1.0, 1_000_000.0, integer = true)
		"distance" -> values.scalar("meters", 0.0, 1_000_000.0)
		"active_calories_burned", "total_calories_burned" -> values.scalar("kilocalories", 0.0, 1_000_000.0)
		"floors_climbed" -> values.scalar("floors", 0.0, 1_000_000.0)
		"exercise_session" -> {
			values.exact("exerciseType", "title", "notes")
			exerciseType(values.text("exerciseType"))
			values.optionalBoundedText("title", 500)
			values.optionalBoundedText("notes", MAX_TEXT)
		}
		"sleep_session" -> validateSleep(request)
		"heart_rate" -> validateHeartRate(request)
		"resting_heart_rate" -> values.scalar("beatsPerMinute", 1.0, 300.0, integer = true)
		"blood_pressure" -> {
			values.exact("systolicMmHg", "diastolicMmHg", "bodyPosition", "measurementLocation")
			values.ranged("systolicMmHg", 20.0, 200.0)
			values.ranged("diastolicMmHg", 10.0, 180.0)
			bloodPressurePosition(values.text("bodyPosition"))
			bloodPressureLocation(values.text("measurementLocation"))
		}
		"blood_glucose" -> {
			values.exact("millimolesPerLiter", "specimenSource", "mealType", "relationToMeal")
			values.ranged("millimolesPerLiter", 0.0, 50.0)
			bloodGlucoseSpecimen(values.text("specimenSource"))
			mealType(values.text("mealType"))
			relationToMeal(values.text("relationToMeal"))
		}
		"oxygen_saturation", "body_fat" -> values.scalar("percentage", 0.0, 100.0)
		"respiratory_rate" -> values.scalar("breathsPerMinute", 0.0, 1_000.0)
		"body_temperature", "basal_body_temperature" -> {
			values.exact("celsius", "measurementLocation")
			values.ranged("celsius", 0.0, 100.0)
			temperatureLocation(values.text("measurementLocation"))
		}
		"weight", "lean_body_mass", "bone_mass" -> values.scalar("kilograms", 0.0, 1_000.0)
		"height" -> values.scalar("meters", 0.0, 3.0)
		"basal_metabolic_rate" -> values.scalar("watts", 0.0, MAX_BMR_WATTS)
		"nutrition" -> validateNutrition(values)
		"hydration" -> values.scalar("liters", 0.0, 100.0)
		"menstruation_flow" -> {
			values.exact("flow")
			menstruationFlow(values.text("flow"))
		}
		"menstruation_period", "intermenstrual_bleeding" -> values.exact()
		"cervical_mucus" -> {
			values.exact("appearance", "sensation")
			cervicalAppearance(values.text("appearance"))
			cervicalSensation(values.text("sensation"))
		}
		"ovulation_test" -> {
			values.exact("result")
			ovulationResult(values.text("result"))
		}
		"sexual_activity" -> {
			values.exact("protection")
			protection(values.text("protection"))
		}
		else -> error("Unsupported Health Connect record type")
	}
}

private fun validateSleep(request: PhoneHealthWriteRequest) {
	val values = request.values
	values.exact("title", "notes", "stages")
	values.optionalBoundedText("title", 500)
	values.optionalBoundedText("notes", MAX_TEXT)
	val stages = values.array("stages").also { check(it.size <= 200) }
	var priorEnd = checkNotNull(request.startTime)
	val sessionEnd = checkNotNull(request.endTime)
	for (item in stages) {
		val stage = item as? JsonObject ?: error("Invalid sleep stage")
		stage.exact("startTime", "endTime", "stage")
		val start = stage.long("startTime")
		val end = stage.long("endTime")
		check(start >= priorEnd && end > start && end <= sessionEnd)
		sleepStage(stage.text("stage"))
		priorEnd = end
	}
}

private fun validateHeartRate(request: PhoneHealthWriteRequest) {
	val values = request.values
	values.exact("samples")
	val samples = values.array("samples").also { check(it.isNotEmpty() && it.size <= 20_000) }
	var prior = checkNotNull(request.startTime) - 1
	val end = checkNotNull(request.endTime)
	for (item in samples) {
		val sample = item as? JsonObject ?: error("Invalid heart-rate sample")
		sample.exact("time", "beatsPerMinute")
		val time = sample.long("time")
		check(time > prior && time <= end)
		sample.ranged("beatsPerMinute", 1.0, 300.0, integer = true)
		prior = time
	}
}

private fun validateNutrition(values: JsonObject) {
	values.exact("name", "mealType", "energyKilocalories", "energyFromFatKilocalories", "nutrientsGrams")
	values.optionalBoundedText("name", 500)
	mealType(values.text("mealType"))
	values.optionalRanged("energyKilocalories", 0.0, 100_000.0)
	values.optionalRanged("energyFromFatKilocalories", 0.0, 100_000.0)
	val nutrients = values["nutrientsGrams"] as? JsonObject ?: error("Invalid nutrients")
	check(nutrients.keys.all { it in NUTRIENTS })
	for ((name, _) in nutrients) nutrients.ranged(name, 0.0, if (name in MACRONUTRIENTS) 100_000.0 else 100.0)
}

private fun nutritionRecord(
	request: PhoneHealthWriteRequest,
	metadata: Metadata,
	startOffset: ZoneOffset,
	endOffset: ZoneOffset,
): NutritionRecord {
	val values = request.values
	val nutrients = values["nutrientsGrams"]!!.jsonObject
	fun mass(name: String) = nutrients.optionalNumber(name)?.grams
	return NutritionRecord(
		startTime = Instant.ofEpochMilli(checkNotNull(request.startTime)),
		startZoneOffset = startOffset,
		endTime = Instant.ofEpochMilli(checkNotNull(request.endTime)),
		endZoneOffset = endOffset,
		metadata = metadata,
		biotin = mass("biotin"),
		caffeine = mass("caffeine"),
		calcium = mass("calcium"),
		energy = values.optionalNumber("energyKilocalories")?.kilocalories,
		energyFromFat = values.optionalNumber("energyFromFatKilocalories")?.kilocalories,
		chloride = mass("chloride"),
		cholesterol = mass("cholesterol"),
		chromium = mass("chromium"),
		copper = mass("copper"),
		dietaryFiber = mass("dietaryFiber"),
		folate = mass("folate"),
		folicAcid = mass("folicAcid"),
		iodine = mass("iodine"),
		iron = mass("iron"),
		magnesium = mass("magnesium"),
		manganese = mass("manganese"),
		molybdenum = mass("molybdenum"),
		monounsaturatedFat = mass("monounsaturatedFat"),
		niacin = mass("niacin"),
		pantothenicAcid = mass("pantothenicAcid"),
		phosphorus = mass("phosphorus"),
		polyunsaturatedFat = mass("polyunsaturatedFat"),
		potassium = mass("potassium"),
		protein = mass("protein"),
		riboflavin = mass("riboflavin"),
		saturatedFat = mass("saturatedFat"),
		selenium = mass("selenium"),
		sodium = mass("sodium"),
		sugar = mass("sugar"),
		thiamin = mass("thiamin"),
		totalCarbohydrate = mass("totalCarbohydrate"),
		totalFat = mass("totalFat"),
		transFat = mass("transFat"),
		unsaturatedFat = mass("unsaturatedFat"),
		vitaminA = mass("vitaminA"),
		vitaminB12 = mass("vitaminB12"),
		vitaminB6 = mass("vitaminB6"),
		vitaminC = mass("vitaminC"),
		vitaminD = mass("vitaminD"),
		vitaminE = mass("vitaminE"),
		vitaminK = mass("vitaminK"),
		zinc = mass("zinc"),
		name = values.optionalText("name"),
		mealType = mealType(values.text("mealType")),
	)
}

private fun JsonObject.exact(vararg allowed: String) = check(keys.all { it in allowed })

private fun JsonObject.scalar(
	field: String,
	min: Double,
	max: Double,
	integer: Boolean = false,
) {
	check(keys == setOf(field))
	ranged(field, min, max, integer)
}

private fun JsonObject.ranged(
	field: String,
	min: Double,
	max: Double,
	integer: Boolean = false,
): Double {
	val value = number(field)
	check(value.isFinite() && value in min..max && (!integer || value % 1.0 == 0.0))
	return value
}

private fun JsonObject.optionalRanged(
	field: String,
	min: Double,
	max: Double,
) {
	if (field in this) ranged(field, min, max)
}

private fun JsonObject.number(field: String): Double =
	(this[field] as? JsonPrimitive)?.doubleOrNull ?: error("$field is invalid")

private fun JsonObject.optionalNumber(field: String): Double? =
	if (field in this) number(field) else null

private fun JsonObject.long(field: String): Long =
	(this[field] as? JsonPrimitive)?.longOrNull ?: error("$field is invalid")

private fun JsonObject.positiveLong(field: String): Long = long(field).also { check(it > 0) }

private fun JsonObject.text(field: String): String =
	(this[field] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull ?: error("$field is invalid")

private fun JsonObject.optionalText(field: String): String? =
	(this[field] as? JsonPrimitive)?.takeIf(JsonPrimitive::isString)?.contentOrNull

private fun JsonObject.optionalBoundedText(
	field: String,
	max: Int,
) {
	if (field !in this) return
	val value = text(field)
	check(value.isNotBlank() && value == value.trim() && value.length <= max && !value.hasInvalidTextControl())
}

private fun String.hasInvalidTextControl(): Boolean = any { it.code == 0x7f || it.code < 0x20 && it !in "\t\n\r" }

private fun JsonObject.array(field: String): JsonArray = this[field] as? JsonArray ?: error("$field is invalid")

private fun exerciseType(value: String): Int = EXERCISE_TYPES[value] ?: error("Invalid exercise type")

private fun sleepStage(value: String): Int = SLEEP_STAGES[value] ?: error("Invalid sleep stage")

private fun mealType(value: String): Int = MEAL_TYPES[value] ?: error("Invalid meal type")

private fun bloodPressurePosition(value: String): Int = BODY_POSITIONS[value] ?: error("Invalid body position")

private fun bloodPressureLocation(value: String): Int = BLOOD_PRESSURE_LOCATIONS[value] ?: error("Invalid measurement location")

private fun bloodGlucoseSpecimen(value: String): Int = SPECIMEN_SOURCES[value] ?: error("Invalid specimen source")

private fun relationToMeal(value: String): Int = RELATIONS_TO_MEAL[value] ?: error("Invalid meal relation")

private fun temperatureLocation(value: String): Int = TEMPERATURE_LOCATIONS[value] ?: error("Invalid temperature location")

private fun menstruationFlow(value: String): Int = MENSTRUATION_FLOWS[value] ?: error("Invalid menstruation flow")

private fun cervicalAppearance(value: String): Int = CERVICAL_APPEARANCES[value] ?: error("Invalid cervical mucus appearance")

private fun cervicalSensation(value: String): Int = CERVICAL_SENSATIONS[value] ?: error("Invalid cervical mucus sensation")

private fun ovulationResult(value: String): Int = OVULATION_RESULTS[value] ?: error("Invalid ovulation result")

private fun protection(value: String): Int = PROTECTION[value] ?: error("Invalid protection value")

private val EXERCISE_TYPES =
	mapOf(
		"badminton" to ExerciseSessionRecord.EXERCISE_TYPE_BADMINTON,
		"baseball" to ExerciseSessionRecord.EXERCISE_TYPE_BASEBALL,
		"basketball" to ExerciseSessionRecord.EXERCISE_TYPE_BASKETBALL,
		"biking" to ExerciseSessionRecord.EXERCISE_TYPE_BIKING,
		"biking_stationary" to ExerciseSessionRecord.EXERCISE_TYPE_BIKING_STATIONARY,
		"boot_camp" to ExerciseSessionRecord.EXERCISE_TYPE_BOOT_CAMP,
		"boxing" to ExerciseSessionRecord.EXERCISE_TYPE_BOXING,
		"calisthenics" to ExerciseSessionRecord.EXERCISE_TYPE_CALISTHENICS,
		"cricket" to ExerciseSessionRecord.EXERCISE_TYPE_CRICKET,
		"dancing" to ExerciseSessionRecord.EXERCISE_TYPE_DANCING,
		"elliptical" to ExerciseSessionRecord.EXERCISE_TYPE_ELLIPTICAL,
		"exercise_class" to ExerciseSessionRecord.EXERCISE_TYPE_EXERCISE_CLASS,
		"fencing" to ExerciseSessionRecord.EXERCISE_TYPE_FENCING,
		"football_american" to ExerciseSessionRecord.EXERCISE_TYPE_FOOTBALL_AMERICAN,
		"football_australian" to ExerciseSessionRecord.EXERCISE_TYPE_FOOTBALL_AUSTRALIAN,
		"frisbee_disc" to ExerciseSessionRecord.EXERCISE_TYPE_FRISBEE_DISC,
		"golf" to ExerciseSessionRecord.EXERCISE_TYPE_GOLF,
		"guided_breathing" to ExerciseSessionRecord.EXERCISE_TYPE_GUIDED_BREATHING,
		"gymnastics" to ExerciseSessionRecord.EXERCISE_TYPE_GYMNASTICS,
		"handball" to ExerciseSessionRecord.EXERCISE_TYPE_HANDBALL,
		"high_intensity_interval_training" to ExerciseSessionRecord.EXERCISE_TYPE_HIGH_INTENSITY_INTERVAL_TRAINING,
		"hiking" to ExerciseSessionRecord.EXERCISE_TYPE_HIKING,
		"ice_hockey" to ExerciseSessionRecord.EXERCISE_TYPE_ICE_HOCKEY,
		"ice_skating" to ExerciseSessionRecord.EXERCISE_TYPE_ICE_SKATING,
		"martial_arts" to ExerciseSessionRecord.EXERCISE_TYPE_MARTIAL_ARTS,
		"paddling" to ExerciseSessionRecord.EXERCISE_TYPE_PADDLING,
		"paragliding" to ExerciseSessionRecord.EXERCISE_TYPE_PARAGLIDING,
		"pilates" to ExerciseSessionRecord.EXERCISE_TYPE_PILATES,
		"racquetball" to ExerciseSessionRecord.EXERCISE_TYPE_RACQUETBALL,
		"rock_climbing" to ExerciseSessionRecord.EXERCISE_TYPE_ROCK_CLIMBING,
		"roller_hockey" to ExerciseSessionRecord.EXERCISE_TYPE_ROLLER_HOCKEY,
		"rowing" to ExerciseSessionRecord.EXERCISE_TYPE_ROWING,
		"rowing_machine" to ExerciseSessionRecord.EXERCISE_TYPE_ROWING_MACHINE,
		"rugby" to ExerciseSessionRecord.EXERCISE_TYPE_RUGBY,
		"running" to ExerciseSessionRecord.EXERCISE_TYPE_RUNNING,
		"running_treadmill" to ExerciseSessionRecord.EXERCISE_TYPE_RUNNING_TREADMILL,
		"sailing" to ExerciseSessionRecord.EXERCISE_TYPE_SAILING,
		"scuba_diving" to ExerciseSessionRecord.EXERCISE_TYPE_SCUBA_DIVING,
		"skating" to ExerciseSessionRecord.EXERCISE_TYPE_SKATING,
		"skiing" to ExerciseSessionRecord.EXERCISE_TYPE_SKIING,
		"snowboarding" to ExerciseSessionRecord.EXERCISE_TYPE_SNOWBOARDING,
		"snowshoeing" to ExerciseSessionRecord.EXERCISE_TYPE_SNOWSHOEING,
		"soccer" to ExerciseSessionRecord.EXERCISE_TYPE_SOCCER,
		"softball" to ExerciseSessionRecord.EXERCISE_TYPE_SOFTBALL,
		"squash" to ExerciseSessionRecord.EXERCISE_TYPE_SQUASH,
		"stair_climbing" to ExerciseSessionRecord.EXERCISE_TYPE_STAIR_CLIMBING,
		"stair_climbing_machine" to ExerciseSessionRecord.EXERCISE_TYPE_STAIR_CLIMBING_MACHINE,
		"strength_training" to ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING,
		"stretching" to ExerciseSessionRecord.EXERCISE_TYPE_STRETCHING,
		"surfing" to ExerciseSessionRecord.EXERCISE_TYPE_SURFING,
		"swimming_open_water" to ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_OPEN_WATER,
		"swimming_pool" to ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_POOL,
		"table_tennis" to ExerciseSessionRecord.EXERCISE_TYPE_TABLE_TENNIS,
		"tennis" to ExerciseSessionRecord.EXERCISE_TYPE_TENNIS,
		"volleyball" to ExerciseSessionRecord.EXERCISE_TYPE_VOLLEYBALL,
		"walking" to ExerciseSessionRecord.EXERCISE_TYPE_WALKING,
		"water_polo" to ExerciseSessionRecord.EXERCISE_TYPE_WATER_POLO,
		"weightlifting" to ExerciseSessionRecord.EXERCISE_TYPE_WEIGHTLIFTING,
		"wheelchair" to ExerciseSessionRecord.EXERCISE_TYPE_WHEELCHAIR,
		"other_workout" to ExerciseSessionRecord.EXERCISE_TYPE_OTHER_WORKOUT,
		"yoga" to ExerciseSessionRecord.EXERCISE_TYPE_YOGA,
	)
private val SLEEP_STAGES =
	mapOf(
		"unknown" to SleepSessionRecord.STAGE_TYPE_UNKNOWN,
		"awake" to SleepSessionRecord.STAGE_TYPE_AWAKE,
		"sleeping" to SleepSessionRecord.STAGE_TYPE_SLEEPING,
		"out_of_bed" to SleepSessionRecord.STAGE_TYPE_OUT_OF_BED,
		"light" to SleepSessionRecord.STAGE_TYPE_LIGHT,
		"deep" to SleepSessionRecord.STAGE_TYPE_DEEP,
		"rem" to SleepSessionRecord.STAGE_TYPE_REM,
		"awake_in_bed" to SleepSessionRecord.STAGE_TYPE_AWAKE_IN_BED,
	)
private val MEAL_TYPES = mapOf("unknown" to MealType.MEAL_TYPE_UNKNOWN, "breakfast" to MealType.MEAL_TYPE_BREAKFAST, "lunch" to MealType.MEAL_TYPE_LUNCH, "dinner" to MealType.MEAL_TYPE_DINNER, "snack" to MealType.MEAL_TYPE_SNACK)
private val BODY_POSITIONS = mapOf("unknown" to BloodPressureRecord.BODY_POSITION_UNKNOWN, "standing" to BloodPressureRecord.BODY_POSITION_STANDING_UP, "sitting" to BloodPressureRecord.BODY_POSITION_SITTING_DOWN, "lying_down" to BloodPressureRecord.BODY_POSITION_LYING_DOWN, "reclining" to BloodPressureRecord.BODY_POSITION_RECLINING)
private val BLOOD_PRESSURE_LOCATIONS = mapOf("unknown" to BloodPressureRecord.MEASUREMENT_LOCATION_UNKNOWN, "left_wrist" to BloodPressureRecord.MEASUREMENT_LOCATION_LEFT_WRIST, "right_wrist" to BloodPressureRecord.MEASUREMENT_LOCATION_RIGHT_WRIST, "left_upper_arm" to BloodPressureRecord.MEASUREMENT_LOCATION_LEFT_UPPER_ARM, "right_upper_arm" to BloodPressureRecord.MEASUREMENT_LOCATION_RIGHT_UPPER_ARM)
private val SPECIMEN_SOURCES = mapOf("unknown" to BloodGlucoseRecord.SPECIMEN_SOURCE_UNKNOWN, "interstitial_fluid" to BloodGlucoseRecord.SPECIMEN_SOURCE_INTERSTITIAL_FLUID, "capillary_blood" to BloodGlucoseRecord.SPECIMEN_SOURCE_CAPILLARY_BLOOD, "plasma" to BloodGlucoseRecord.SPECIMEN_SOURCE_PLASMA, "serum" to BloodGlucoseRecord.SPECIMEN_SOURCE_SERUM, "tears" to BloodGlucoseRecord.SPECIMEN_SOURCE_TEARS, "whole_blood" to BloodGlucoseRecord.SPECIMEN_SOURCE_WHOLE_BLOOD)
private val RELATIONS_TO_MEAL = mapOf("unknown" to BloodGlucoseRecord.RELATION_TO_MEAL_UNKNOWN, "general" to BloodGlucoseRecord.RELATION_TO_MEAL_GENERAL, "fasting" to BloodGlucoseRecord.RELATION_TO_MEAL_FASTING, "before_meal" to BloodGlucoseRecord.RELATION_TO_MEAL_BEFORE_MEAL, "after_meal" to BloodGlucoseRecord.RELATION_TO_MEAL_AFTER_MEAL)
private val TEMPERATURE_LOCATIONS = mapOf("unknown" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_UNKNOWN, "armpit" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_ARMPIT, "finger" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_FINGER, "forehead" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_FOREHEAD, "mouth" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_MOUTH, "rectum" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_RECTUM, "temporal_artery" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_TEMPORAL_ARTERY, "toe" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_TOE, "ear" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_EAR, "wrist" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_WRIST, "vagina" to BodyTemperatureMeasurementLocation.MEASUREMENT_LOCATION_VAGINA)
private val MENSTRUATION_FLOWS = mapOf("unknown" to MenstruationFlowRecord.FLOW_UNKNOWN, "light" to MenstruationFlowRecord.FLOW_LIGHT, "medium" to MenstruationFlowRecord.FLOW_MEDIUM, "heavy" to MenstruationFlowRecord.FLOW_HEAVY)
private val CERVICAL_APPEARANCES = mapOf("unknown" to CervicalMucusRecord.APPEARANCE_UNKNOWN, "dry" to CervicalMucusRecord.APPEARANCE_DRY, "sticky" to CervicalMucusRecord.APPEARANCE_STICKY, "creamy" to CervicalMucusRecord.APPEARANCE_CREAMY, "watery" to CervicalMucusRecord.APPEARANCE_WATERY, "egg_white" to CervicalMucusRecord.APPEARANCE_EGG_WHITE, "unusual" to CervicalMucusRecord.APPEARANCE_UNUSUAL)
private val CERVICAL_SENSATIONS = mapOf("unknown" to CervicalMucusRecord.SENSATION_UNKNOWN, "light" to CervicalMucusRecord.SENSATION_LIGHT, "medium" to CervicalMucusRecord.SENSATION_MEDIUM, "heavy" to CervicalMucusRecord.SENSATION_HEAVY)
private val OVULATION_RESULTS = mapOf("inconclusive" to OvulationTestRecord.RESULT_INCONCLUSIVE, "positive" to OvulationTestRecord.RESULT_POSITIVE, "high" to OvulationTestRecord.RESULT_HIGH, "negative" to OvulationTestRecord.RESULT_NEGATIVE)
private val PROTECTION = mapOf("unknown" to SexualActivityRecord.PROTECTION_USED_UNKNOWN, "protected" to SexualActivityRecord.PROTECTION_USED_PROTECTED, "unprotected" to SexualActivityRecord.PROTECTION_USED_UNPROTECTED)
private val NUTRIENTS =
	setOf("biotin", "protein", "totalCarbohydrate", "totalFat", "saturatedFat", "unsaturatedFat", "monounsaturatedFat", "polyunsaturatedFat", "transFat", "sugar", "dietaryFiber", "sodium", "calcium", "chloride", "chromium", "copper", "iron", "magnesium", "manganese", "phosphorus", "potassium", "selenium", "zinc", "caffeine", "cholesterol", "vitaminA", "vitaminB6", "vitaminB12", "vitaminC", "vitaminD", "vitaminE", "vitaminK", "thiamin", "riboflavin", "niacin", "folate", "folicAcid", "iodine", "molybdenum", "pantothenicAcid")
private val MACRONUTRIENTS = setOf("protein", "totalCarbohydrate", "totalFat", "saturatedFat", "unsaturatedFat", "monounsaturatedFat", "polyunsaturatedFat", "transFat", "sugar", "dietaryFiber")
private const val MAX_TEXT = 4_000
private const val MAX_CLOCK_SKEW_MS = 5 * 60_000L
private const val MAX_BMR_WATTS = 484.259259
