package clara.app.system.health

import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.ActiveCaloriesBurnedRecord
import androidx.health.connect.client.records.BasalBodyTemperatureRecord
import androidx.health.connect.client.records.BasalMetabolicRateRecord
import androidx.health.connect.client.records.BloodGlucoseRecord
import androidx.health.connect.client.records.BloodPressureRecord
import androidx.health.connect.client.records.BodyFatRecord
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
import kotlin.reflect.KClass

enum class PhoneHealthCategory {
	ACTIVITY,
	EXERCISE,
	SLEEP,
	VITALS,
	BODY_MEASUREMENTS,
	NUTRITION,
	REPRODUCTIVE,
}

enum class PhoneHealthTemporalKind {
	INSTANT,
	INTERVAL,
	SERIES,
}

data class PhoneHealthRecordDefinition(
	val id: String,
	val label: String,
	val category: PhoneHealthCategory,
	val temporal: PhoneHealthTemporalKind,
	val recordClass: KClass<out Record>,
) {
	val readPermission: String = HealthPermission.getReadPermission(recordClass)
	val writePermission: String = HealthPermission.getWritePermission(recordClass)
}

/** The stable Health Connect 1.1 surface supported end-to-end by Clara Core. */
object PhoneHealthCatalog {
	val records: List<PhoneHealthRecordDefinition> =
		listOf(
			definition("steps", "Steps", PhoneHealthCategory.ACTIVITY, PhoneHealthTemporalKind.INTERVAL, StepsRecord::class),
			definition("distance", "Distance", PhoneHealthCategory.ACTIVITY, PhoneHealthTemporalKind.INTERVAL, DistanceRecord::class),
			definition(
				"active_calories_burned",
				"Active calories",
				PhoneHealthCategory.ACTIVITY,
				PhoneHealthTemporalKind.INTERVAL,
				ActiveCaloriesBurnedRecord::class,
			),
			definition(
				"total_calories_burned",
				"Total calories",
				PhoneHealthCategory.ACTIVITY,
				PhoneHealthTemporalKind.INTERVAL,
				TotalCaloriesBurnedRecord::class,
			),
			definition(
				"floors_climbed",
				"Floors climbed",
				PhoneHealthCategory.ACTIVITY,
				PhoneHealthTemporalKind.INTERVAL,
				FloorsClimbedRecord::class,
			),
			definition(
				"exercise_session",
				"Exercise sessions",
				PhoneHealthCategory.EXERCISE,
				PhoneHealthTemporalKind.INTERVAL,
				ExerciseSessionRecord::class,
			),
			definition(
				"sleep_session",
				"Sleep sessions",
				PhoneHealthCategory.SLEEP,
				PhoneHealthTemporalKind.INTERVAL,
				SleepSessionRecord::class,
			),
			definition("heart_rate", "Heart rate", PhoneHealthCategory.VITALS, PhoneHealthTemporalKind.SERIES, HeartRateRecord::class),
			definition(
				"resting_heart_rate",
				"Resting heart rate",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				RestingHeartRateRecord::class,
			),
			definition(
				"blood_pressure",
				"Blood pressure",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				BloodPressureRecord::class,
			),
			definition(
				"blood_glucose",
				"Blood glucose",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				BloodGlucoseRecord::class,
			),
			definition(
				"oxygen_saturation",
				"Oxygen saturation",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				OxygenSaturationRecord::class,
			),
			definition(
				"respiratory_rate",
				"Respiratory rate",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				RespiratoryRateRecord::class,
			),
			definition(
				"body_temperature",
				"Body temperature",
				PhoneHealthCategory.VITALS,
				PhoneHealthTemporalKind.INSTANT,
				BodyTemperatureRecord::class,
			),
			definition(
				"weight",
				"Weight",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				WeightRecord::class,
			),
			definition(
				"height",
				"Height",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				HeightRecord::class,
			),
			definition(
				"body_fat",
				"Body fat",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				BodyFatRecord::class,
			),
			definition(
				"lean_body_mass",
				"Lean body mass",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				LeanBodyMassRecord::class,
			),
			definition(
				"bone_mass",
				"Bone mass",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				BoneMassRecord::class,
			),
			definition(
				"basal_metabolic_rate",
				"Basal metabolic rate",
				PhoneHealthCategory.BODY_MEASUREMENTS,
				PhoneHealthTemporalKind.INSTANT,
				BasalMetabolicRateRecord::class,
			),
			definition("nutrition", "Nutrition", PhoneHealthCategory.NUTRITION, PhoneHealthTemporalKind.INTERVAL, NutritionRecord::class),
			definition("hydration", "Hydration", PhoneHealthCategory.NUTRITION, PhoneHealthTemporalKind.INTERVAL, HydrationRecord::class),
			definition(
				"menstruation_flow",
				"Menstruation flow",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				MenstruationFlowRecord::class,
			),
			definition(
				"menstruation_period",
				"Menstruation periods",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INTERVAL,
				MenstruationPeriodRecord::class,
			),
			definition(
				"cervical_mucus",
				"Cervical mucus",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				CervicalMucusRecord::class,
			),
			definition(
				"ovulation_test",
				"Ovulation tests",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				OvulationTestRecord::class,
			),
			definition(
				"sexual_activity",
				"Sexual activity",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				SexualActivityRecord::class,
			),
			definition(
				"basal_body_temperature",
				"Basal body temperature",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				BasalBodyTemperatureRecord::class,
			),
			definition(
				"intermenstrual_bleeding",
				"Intermenstrual bleeding",
				PhoneHealthCategory.REPRODUCTIVE,
				PhoneHealthTemporalKind.INSTANT,
				IntermenstrualBleedingRecord::class,
			),
		)

	private val byId = records.associateBy(PhoneHealthRecordDefinition::id)
	private val byClass = records.associateBy(PhoneHealthRecordDefinition::recordClass)

	fun get(id: String): PhoneHealthRecordDefinition? = byId[id]

	fun get(record: Record): PhoneHealthRecordDefinition? = byClass[record::class]

	fun require(id: String): PhoneHealthRecordDefinition = requireNotNull(get(id)) { "Unsupported Health Connect record type: $id" }

	private fun definition(
		id: String,
		label: String,
		category: PhoneHealthCategory,
		temporal: PhoneHealthTemporalKind,
		recordClass: KClass<out Record>,
	) = PhoneHealthRecordDefinition(id, label, category, temporal, recordClass)
}
