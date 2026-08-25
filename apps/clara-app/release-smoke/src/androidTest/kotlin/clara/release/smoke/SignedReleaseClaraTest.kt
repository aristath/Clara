package clara.release.smoke

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.net.Uri
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Cross-process acceptance test for the exact optimized, signed Clara APK. */
class SignedReleaseClaraTest {
	@Test
	fun pairsNavigatesAndExposesEveryNativeSurface() {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		val arguments = InstrumentationRegistry.getArguments()
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "LAN_V4"
		val expectedLabel = if (expectedRoute == "TOR") "Private route" else "On this network"
		val context = instrumentation.context
		val packageInfo = context.packageManager.getPackageInfo(CLARA_PACKAGE, 0)
		val device = UiDevice.getInstance(instrumentation)

		assertEquals("2026.8.25", packageInfo.versionName)
		assertFalse(packageInfo.applicationInfo!!.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)

		val encoded = requireNotNull(arguments.getString(ARG_PAIRING_PAYLOAD))
		val payload = String(Base64.decode(encoded, Base64.DEFAULT), Charsets.UTF_8)
		context.startActivity(
			Intent(Intent.ACTION_VIEW, Uri.parse(payload))
				.setPackage(CLARA_PACKAGE)
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
		)
		assertTrue(device.wait(Until.hasObject(By.desc("Connection: $expectedLabel")), PAIRING_TIMEOUT_MS))

		openAndRequire(device, "Calendar", "Agenda")
		openAndRequire(device, "Todos", "Open")
		openAndRequire(device, "Chat", "Message Clara…")
		clickText(device, "More")
		assertTrue(device.wait(Until.hasObject(By.text("The rest of Clara")), SCREEN_TIMEOUT_MS))
		device.waitForIdle()
		clickMoreDestination(device, "Overview")
		assertTrue("Overview did not open", device.wait(Until.hasObject(By.desc("Back to More")), SCREEN_TIMEOUT_MS))
		assertTrue("Overview did not load", device.wait(Until.hasObject(By.textContains("Hello,")), SCREEN_TIMEOUT_MS))
		device.pressBack()
		assertTrue(device.wait(Until.hasObject(By.text("The rest of Clara")), SCREEN_TIMEOUT_MS))
		for (destination in DESTINATIONS) {
			assertNotNull("Missing More destination: $destination", findMoreDestination(device, destination))
		}
	}

	private fun openAndRequire(
		device: UiDevice,
		destination: String,
		marker: String,
	) {
		clickText(device, destination)
		assertTrue("$destination did not load", device.wait(Until.hasObject(By.text(marker)), SCREEN_TIMEOUT_MS))
	}

	private fun clickText(
		device: UiDevice,
		text: String,
	) {
		repeat(4) {
			val item = requireNotNull(device.wait(Until.findObject(By.text(text)), SCREEN_TIMEOUT_MS)) { "Missing text: $text" }
			try {
				clickAction(device, item)
				return
			} catch (_: StaleObjectException) {
				device.waitForIdle()
			}
		}
		throw AssertionError("Could not click text: $text")
	}

	private fun clickMoreDestination(
		device: UiDevice,
		text: String,
	) {
		repeat(4) {
			val item = findMoreDestination(device, text)
			assertNotNull("Missing More destination: $text", item)
			try {
				clickAction(device, item!!)
				return
			} catch (_: StaleObjectException) {
				device.waitForIdle()
			}
		}
		throw AssertionError("Could not click More destination: $text")
	}

	private fun findMoreDestination(
		device: UiDevice,
		text: String,
	): UiObject2? {
		repeat(6) {
			device.wait(Until.findObject(By.text(text)), SHORT_TIMEOUT_MS)?.let { item ->
				if (item.visibleBounds.centerY() <= device.displayHeight * 2 / 3) return item
			}
			device.swipe(device.displayWidth / 2, device.displayHeight * 3 / 4, device.displayWidth / 2, device.displayHeight / 3, 20)
			device.waitForIdle()
		}
		return device.findObject(By.text(text))
	}

	private fun clickAction(
		device: UiDevice,
		item: UiObject2,
	) {
		var target = item
		while (!target.isClickable && target.parent != null) target = target.parent
		assertTrue("No clickable action contains ${item.text}", target.isClickable)
		val center = target.visibleCenter
		device.executeShellCommand("input tap ${center.x} ${center.y}")
	}

	private companion object {
		const val CLARA_PACKAGE = "clara.app"
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val PAIRING_TIMEOUT_MS = 180_000L
		const val SCREEN_TIMEOUT_MS = 30_000L
		const val SHORT_TIMEOUT_MS = 1_000L
		val DESTINATIONS =
			listOf(
				"Overview",
				"Profile",
				"Files",
				"Artifacts",
				"Memory",
				"Skills",
				"Settings",
				"Connect",
				"Diagnostics",
			)
	}
}
