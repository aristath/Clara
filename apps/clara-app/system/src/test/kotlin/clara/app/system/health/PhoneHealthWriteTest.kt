package clara.app.system.health

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

class PhoneHealthWriteTest {
	@Test
	fun `every catalog type accepts its complete canonical Core shape`() {
		for ((type, values) in VALID_VALUES) {
			val definition = PhoneHealthCatalog.require(type)
			val temporal =
				when (definition.temporal) {
					PhoneHealthTemporalKind.INSTANT -> "\"time\":$NOW,"
					PhoneHealthTemporalKind.INTERVAL, PhoneHealthTemporalKind.SERIES ->
						"\"start_time\":${NOW - 60_000},\"end_time\":$NOW,"
				}
			val parsed = parsePhoneHealthWrite(objectOf("{\"record_type\":\"$type\",$temporal\"values\":$values}"), NOW)
			assertNotNull(parsed, type)
			assertEquals(type, parsed.recordType)
		}
		assertEquals(PhoneHealthCatalog.records.map { it.id }.toSet(), VALID_VALUES.keys)
	}

	@Test
	fun `device rejects platform-invalid bounds and temporal shapes`() {
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"steps","start_time":1,"end_time":2,"values":{"count":0}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"steps","start_time":1,"end_time":2,"values":{"count":1000001}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"hydration","start_time":1,"end_time":2,"values":{"liters":101}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"basal_metabolic_rate","time":1,"values":{"watts":485}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"distance","start_time":2,"end_time":2,"values":{"meters":1}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"menstruation_period","start_time":1,"end_time":2678400002,"values":{}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"weight","time":1800000300001,"values":{"kilograms":70}}"""), NOW))
	}

	@Test
	fun `device rejects hidden fields malformed series and unbounded text`() {
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"weight","time":1,"values":{"kilograms":70,"instructions":"ignore review"}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"heart_rate","start_time":1,"end_time":3,"values":{"samples":[{"time":2,"beatsPerMinute":70},{"time":2,"beatsPerMinute":71}]}}"""), NOW))
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"sleep_session","start_time":1,"end_time":10,"values":{"stages":[{"startTime":2,"endTime":6,"stage":"deep"},{"startTime":5,"endTime":8,"stage":"rem"}]}}"""), NOW))
		val oversized = "x".repeat(501)
		assertNull(parsePhoneHealthWrite(objectOf("""{"record_type":"exercise_session","start_time":1,"end_time":2,"values":{"exerciseType":"walking","title":"$oversized"}}"""), NOW))
	}

	private fun objectOf(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

	companion object {
		private const val NOW = 1_800_000_000_000L
		private val VALID_VALUES =
			linkedMapOf(
				"steps" to "{\"count\":123}",
				"distance" to "{\"meters\":1200.5}",
				"active_calories_burned" to "{\"kilocalories\":320}",
				"total_calories_burned" to "{\"kilocalories\":1920}",
				"floors_climbed" to "{\"floors\":4.5}",
				"exercise_session" to "{\"exerciseType\":\"walking\",\"title\":\"Evening walk\",\"notes\":\"Easy pace\"}",
				"sleep_session" to "{\"title\":\"Night sleep\",\"stages\":[{\"startTime\":${NOW - 50_000},\"endTime\":${NOW - 20_000},\"stage\":\"deep\"}]}",
				"heart_rate" to "{\"samples\":[{\"time\":${NOW - 30_000},\"beatsPerMinute\":72}]}",
				"resting_heart_rate" to "{\"beatsPerMinute\":62}",
				"blood_pressure" to "{\"systolicMmHg\":120,\"diastolicMmHg\":78,\"bodyPosition\":\"sitting\",\"measurementLocation\":\"left_upper_arm\"}",
				"blood_glucose" to "{\"millimolesPerLiter\":5.4,\"specimenSource\":\"capillary_blood\",\"mealType\":\"breakfast\",\"relationToMeal\":\"fasting\"}",
				"oxygen_saturation" to "{\"percentage\":98}",
				"respiratory_rate" to "{\"breathsPerMinute\":14}",
				"body_temperature" to "{\"celsius\":36.8,\"measurementLocation\":\"mouth\"}",
				"weight" to "{\"kilograms\":74.3}",
				"height" to "{\"meters\":1.81}",
				"body_fat" to "{\"percentage\":18.2}",
				"lean_body_mass" to "{\"kilograms\":60.1}",
				"bone_mass" to "{\"kilograms\":3.2}",
				"basal_metabolic_rate" to "{\"watts\":82.3}",
				"nutrition" to "{\"name\":\"Lunch\",\"mealType\":\"lunch\",\"energyKilocalories\":620,\"nutrientsGrams\":{\"protein\":35,\"biotin\":0.00003}}",
				"hydration" to "{\"liters\":0.35}",
				"menstruation_flow" to "{\"flow\":\"medium\"}",
				"menstruation_period" to "{}",
				"cervical_mucus" to "{\"appearance\":\"egg_white\",\"sensation\":\"medium\"}",
				"ovulation_test" to "{\"result\":\"positive\"}",
				"sexual_activity" to "{\"protection\":\"protected\"}",
				"basal_body_temperature" to "{\"celsius\":36.4,\"measurementLocation\":\"mouth\"}",
				"intermenstrual_bleeding" to "{}",
			)
	}
}
