package clara.app.ui.assistant

import clara.app.system.context.PhoneContextAccessState
import clara.app.system.context.PhoneContextConfiguration
import clara.app.system.context.PhoneContextPermissions
import clara.app.system.context.PhoneLocationMode
import clara.app.system.context.PhoneLocationPrecision
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Test

class PhoneContextAccessControlTest {
	@Test
	fun `permissions are requested in Android's required order`() {
		val desired =
			PhoneContextConfiguration(
				locationMode = PhoneLocationMode.BACKGROUND,
				precision = PhoneLocationPrecision.PRECISE,
				activityEnabled = true,
				deviceStateEnabled = true,
				bluetoothEnabled = true,
			)

		assertEquals(PhoneContextPermissionStep.LOCATION, requiredPhoneContextPermission(desired, permissions()))
		assertEquals(
			PhoneContextPermissionStep.LOCATION,
			requiredPhoneContextPermission(desired, permissions(coarse = true)),
		)
		assertEquals(
			PhoneContextPermissionStep.BACKGROUND_LOCATION,
			requiredPhoneContextPermission(desired, permissions(coarse = true, precise = true)),
		)
		assertEquals(
			PhoneContextPermissionStep.ACTIVITY,
			requiredPhoneContextPermission(desired, permissions(coarse = true, precise = true, background = true)),
		)
		assertEquals(
			PhoneContextPermissionStep.BLUETOOTH,
			requiredPhoneContextPermission(
				desired,
				permissions(coarse = true, precise = true, background = true, activity = true),
			),
		)
		assertNull(
			requiredPhoneContextPermission(
				desired,
				permissions(coarse = true, precise = true, background = true, activity = true, bluetooth = true),
			),
		)
	}

	@Test
	fun `on demand approximate access never widens its permission request`() {
		val desired = PhoneContextConfiguration(locationMode = PhoneLocationMode.ON_DEMAND)

		assertEquals(PhoneContextPermissionStep.LOCATION, requiredPhoneContextPermission(desired, permissions()))
		assertNull(requiredPhoneContextPermission(desired, permissions(coarse = true)))
	}

	@Test
	fun `disabled categories require no Android permission`() {
		assertNull(requiredPhoneContextPermission(PhoneContextConfiguration(), permissions()))
	}

	@Test
	fun `summary states the effective authority and collection state`() {
		assertEquals("Off · Never collected", phoneContextStatus(state(consented = false)))
		assertEquals(
			"On demand · Approximate · Never collected",
			phoneContextStatus(
				state(
					consented = true,
					effective = PhoneContextConfiguration(locationMode = PhoneLocationMode.ON_DEMAND),
				),
			),
		)
		assertEquals(
			"Background · Precise · Never collected",
			phoneContextStatus(
				state(
					consented = true,
					effective =
						PhoneContextConfiguration(
							locationMode = PhoneLocationMode.BACKGROUND,
							precision = PhoneLocationPrecision.PRECISE,
						),
				),
			),
		)
		assertEquals(
			"Activity + Device · Never collected",
			phoneContextStatus(
				state(
					consented = true,
					effective = PhoneContextConfiguration(activityEnabled = true, deviceStateEnabled = true),
				),
			),
		)
	}

	@Test
	fun `summary prioritizes revoked authority over stale effective access`() {
		assertEquals(
			"Paused · Android location access is off",
			phoneContextStatus(
				state(
					consented = true,
					effective = PhoneContextConfiguration(),
					pausedReasons = listOf("Android location access is off"),
				),
			),
		)
		assertEquals(
			"Paused · 2 access settings need attention",
			phoneContextStatus(
				state(
					consented = true,
					effective = PhoneContextConfiguration(),
					pausedReasons = listOf("Background location is off", "Activity recognition is off"),
				),
			),
		)
	}

	private fun permissions(
		coarse: Boolean = false,
		precise: Boolean = false,
		background: Boolean = false,
		activity: Boolean = false,
		bluetooth: Boolean = false,
	) = PhoneContextPermissions(coarse, precise, background, activity, bluetooth)

	private fun state(
		consented: Boolean,
		effective: PhoneContextConfiguration = PhoneContextConfiguration(),
		pausedReasons: List<String> = emptyList(),
	) = PhoneContextAccessState(
		consented = consented,
		desired = effective,
		effective = effective,
		permissions = permissions(),
		places = emptyList(),
		retainedObservations = 0,
		pendingChanges = 0,
		failedChanges = 0,
		lastCollectedAt = null,
		lastSyncedAt = null,
		pausedReasons = pausedReasons,
		error = null,
	)
}
