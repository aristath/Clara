package clara.app.system.health

import android.content.Context
import androidx.health.connect.client.records.Record
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.security.SensitivePayloadCodec
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class PhoneHealthWriteInstrumentedTest {
	private lateinit var context: Context

	@Before
	fun prepare() {
		context = ApplicationProvider.getApplicationContext()
		context.deleteDatabase(MirrorDb.NAME)
		PhoneHealthAccess.clear(context)
		SensitivePayloadCodec.clear(context)
	}

	@After
	fun clean() {
		context.deleteDatabase(MirrorDb.NAME)
		PhoneHealthAccess.clear(context)
		SensitivePayloadCodec.clear(context)
	}

	@Test
	fun allCanonicalTypesBuildTheExactHealthConnectClass() {
		for ((type, values) in VALID_VALUES) {
			val definition = PhoneHealthCatalog.require(type)
			val temporal =
				when (definition.temporal) {
					PhoneHealthTemporalKind.INSTANT -> "\"time\":$NOW,"
					PhoneHealthTemporalKind.INTERVAL, PhoneHealthTemporalKind.SERIES ->
						"\"start_time\":${NOW - 60_000},\"end_time\":$NOW,"
				}
			val request =
				checkNotNull(parsePhoneHealthWrite(objectOf("{\"record_type\":\"$type\",$temporal\"values\":$values}"), NOW))
			val record = buildPhoneHealthRecord(request, "clara-health:test-$type")
			assertEquals(definition.recordClass, record::class)
			assertEquals("clara-health:test-$type", record.metadata.clientRecordId)
			assertJsonEquivalent(request.values, phoneHealthValues(record), type)
		}
	}

	@Test
	fun reviewedWriteRechecksFingerprintAuthorityAndReportsTheHealthRecordId() =
		runBlocking {
			val id = "00000000-0000-4000-8000-000000000029"
			val row = healthCommand(id)
			MirrorDb(context).use { db ->
				db.replaceRows("deviceCommands", mapOf("deviceCommands:$id" to row))
				db.markPhoneDeviceCommandAwaiting(id, 123, NOW)
			}
			val envelope = checkNotNull(PhoneHealthWriteCoordinator.command(context, id))
			var inserted: Record? = null
			val writer = PhoneHealthRecordWriter {
				inserted = it
				"health-connect-record-29"
			}
			val authority = writeAuthority("weight")

			val stale =
				PhoneHealthWriteCoordinator.executeReviewed(
					context,
					id,
					"stale-fingerprint",
					NOW,
					NOW,
					writer,
					{ authority },
				)
			assertTrue(stale is PhoneHealthWriteResult.Blocked)
			assertEquals(null, inserted)
			assertEquals("awaiting", MirrorDb(context).use { it.phoneDeviceCommandDeliveries().getValue(id).status })

			val result =
				PhoneHealthWriteCoordinator.executeReviewed(
					context,
					id,
					envelope.fingerprint,
					NOW,
					NOW,
					writer,
					{ authority },
				)
			assertEquals(PhoneHealthWriteResult.Executed("health-connect-record-29"), result)
			assertEquals("clara-health:$id", inserted?.metadata?.clientRecordId)
			MirrorDb(context).use { db ->
				val resultItem = db.pendingOutbox().single { it.op == "phone.device.command.result" }
				val payload = Json.parseToJsonElement(resultItem.payload).jsonObject
				assertEquals("executed", payload.getValue("status").jsonPrimitive.content)
				assertEquals("health-connect-record-29", payload.getValue("health_record_id").jsonPrimitive.content)
				assertEquals("reported", db.phoneDeviceCommandDeliveries().getValue(id).status)
			}
		}

	@Test
	fun writeNeverClaimsWithoutTheExactLocalTypeGrant() =
		runBlocking {
			val id = "00000000-0000-4000-8000-000000000030"
			MirrorDb(context).use { db ->
				db.replaceRows("deviceCommands", mapOf("deviceCommands:$id" to healthCommand(id)))
				db.markPhoneDeviceCommandAwaiting(id, 124, NOW)
			}
			val envelope = checkNotNull(PhoneHealthWriteCoordinator.command(context, id))
			var inserted = false
			val result =
				PhoneHealthWriteCoordinator.executeReviewed(
					context,
					id,
					envelope.fingerprint,
					NOW,
					NOW,
					PhoneHealthRecordWriter { inserted = true; "never" },
					{ writeAuthority("steps") },
				)
			assertTrue(result is PhoneHealthWriteResult.Blocked)
			assertFalse(inserted)
			assertEquals("awaiting", MirrorDb(context).use { it.phoneDeviceCommandDeliveries().getValue(id).status })
		}

	private fun healthCommand(id: String): String =
		"""{"id":"$id","kind":"health_write","record_type":"weight","time":${NOW - 1_000},"values":{"kilograms":74.3},"requested_by":"clara","confirmation_policy":"biometric","created_at":${NOW - 2_000},"expires_at":${NOW + 60_000}}"""

	private fun writeAuthority(type: String): PhoneHealthAccessState =
		PhoneHealthAccessState(
			availability = PhoneHealthAvailability.AVAILABLE,
			desired = PhoneHealthConfiguration(enabled = true, writeTypes = setOf(type)),
			effective = PhoneHealthConfiguration(enabled = true, writeTypes = setOf(type), updatedAt = NOW),
			typeGrants = PhoneHealthCatalog.records.associate { it.id to PhoneHealthTypeGrant(false, it.id == type) },
			backgroundReadSupported = false,
			historyReadSupported = false,
			backgroundReadGranted = false,
			historyReadGranted = false,
			pendingChanges = 0,
			failedChanges = 0,
			lastCollectedAt = null,
			lastSyncedAt = null,
			error = null,
		)

	private fun objectOf(raw: String): JsonObject = Json.parseToJsonElement(raw).jsonObject

	private fun assertJsonEquivalent(
		expected: JsonElement,
		actual: JsonElement,
		path: String,
	) {
		when {
			expected is JsonObject && actual is JsonObject -> {
				assertEquals("Keys changed at $path", expected.keys, actual.keys)
				for (key in expected.keys) assertJsonEquivalent(expected.getValue(key), actual.getValue(key), "$path.$key")
			}
			expected is JsonArray && actual is JsonArray -> {
				assertEquals("Array length changed at $path", expected.size, actual.size)
				expected.indices.forEach { assertJsonEquivalent(expected[it], actual[it], "$path[$it]") }
			}
			expected is JsonPrimitive && actual is JsonPrimitive && expected.doubleOrNull != null && actual.doubleOrNull != null ->
				assertEquals("Number changed at $path", expected.doubleOrNull!!, actual.doubleOrNull!!, 0.000_000_1)
			else -> assertEquals("Value changed at $path", expected, actual)
		}
	}

	companion object {
		private const val NOW = 1_780_000_000_000L
		private val VALID_VALUES =
			linkedMapOf(
				"steps" to "{\"count\":123}",
				"distance" to "{\"meters\":1200.5}",
				"active_calories_burned" to "{\"kilocalories\":320}",
				"total_calories_burned" to "{\"kilocalories\":1920}",
				"floors_climbed" to "{\"floors\":4.5}",
				"exercise_session" to "{\"exerciseType\":\"walking\",\"title\":\"Evening walk\",\"notes\":\"Easy pace\"}",
				"sleep_session" to "{\"stages\":[{\"startTime\":${NOW - 50_000},\"endTime\":${NOW - 20_000},\"stage\":\"deep\"}]}",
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
