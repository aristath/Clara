package clara.app.system.health

import androidx.health.connect.client.permission.HealthPermission
import org.junit.jupiter.api.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PhoneHealthCatalogTest {
	@Test
	fun `catalog exactly matches the stable Core health surface`() {
		assertEquals(
			setOf(
				"steps",
				"distance",
				"active_calories_burned",
				"total_calories_burned",
				"floors_climbed",
				"exercise_session",
				"sleep_session",
				"heart_rate",
				"resting_heart_rate",
				"blood_pressure",
				"blood_glucose",
				"oxygen_saturation",
				"respiratory_rate",
				"body_temperature",
				"weight",
				"height",
				"body_fat",
				"lean_body_mass",
				"bone_mass",
				"basal_metabolic_rate",
				"nutrition",
				"hydration",
				"menstruation_flow",
				"menstruation_period",
				"cervical_mucus",
				"ovulation_test",
				"sexual_activity",
				"basal_body_temperature",
				"intermenstrual_bleeding",
			),
			PhoneHealthCatalog.records.mapTo(hashSetOf(), PhoneHealthRecordDefinition::id),
		)
		assertEquals(29, PhoneHealthCatalog.records.size)
		assertEquals(29, PhoneHealthCatalog.records.map(PhoneHealthRecordDefinition::recordClass).distinct().size)
	}

	@Test
	fun `logical types preserve shared Android permissions without merging Clara consent`() {
		val flow = PhoneHealthCatalog.require("menstruation_flow")
		val period = PhoneHealthCatalog.require("menstruation_period")
		assertEquals(flow.readPermission, period.readPermission)
		assertEquals(flow.writePermission, period.writePermission)

		val permissions = phoneHealthPermissions(setOf(flow.id, period.id), emptySet(), 30, backgroundRead = false)
		assertEquals(setOf(flow.readPermission), permissions)
	}

	@Test
	fun `requested authority includes only selected direction and special access`() {
		val steps = PhoneHealthCatalog.require("steps")
		val weight = PhoneHealthCatalog.require("weight")
		val permissions = phoneHealthPermissions(setOf(steps.id), setOf(weight.id), 365, backgroundRead = true)

		assertEquals(
			setOf(
				steps.readPermission,
				weight.writePermission,
				HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY,
				HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND,
			),
			permissions,
		)
		assertFalse(weight.readPermission in permissions)
		assertFalse(steps.writePermission in permissions)
	}

	@Test
	fun `effective authority shrinks to real grants and platform features`() {
		val steps = PhoneHealthCatalog.require("steps")
		val weight = PhoneHealthCatalog.require("weight")
		val desired =
			PhoneHealthConfiguration(
				enabled = true,
				readTypes = setOf(steps.id, weight.id),
				writeTypes = setOf(weight.id),
				historyDays = 365,
				backgroundRead = true,
				retentionDays = 900,
			)
		val effective =
			effectivePhoneHealthConfiguration(
				desired,
				PhoneHealthAvailability.AVAILABLE,
				setOf(steps.readPermission, weight.writePermission),
				backgroundReadSupported = false,
				historyReadSupported = false,
				now = 123,
			)

		assertTrue(effective.enabled)
		assertEquals(setOf(steps.id), effective.readTypes)
		assertEquals(setOf(weight.id), effective.writeTypes)
		assertEquals(30, effective.historyDays)
		assertFalse(effective.backgroundRead)
		assertEquals(900, effective.retentionDays)
		assertEquals(123, effective.updatedAt)
	}

	@Test
	fun `unavailable Health Connect publishes no authority`() {
		val desired =
			PhoneHealthConfiguration(
				enabled = true,
				readTypes = setOf("steps"),
				retentionDays = 365,
			)
		val effective =
			effectivePhoneHealthConfiguration(
				desired,
				PhoneHealthAvailability.UNAVAILABLE,
				setOf(PhoneHealthCatalog.require("steps").readPermission),
				backgroundReadSupported = true,
				historyReadSupported = true,
				now = 55,
			)

		assertFalse(effective.enabled)
		assertTrue(effective.readTypes.isEmpty())
		assertTrue(effective.writeTypes.isEmpty())
	}
}
