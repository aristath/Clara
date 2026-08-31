package clara.release.smoke

import android.Manifest
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.SystemClock
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.util.regex.Pattern
import kotlin.math.roundToInt

/** Cross-process acceptance test for the exact optimized, signed Clara APK. */
class SignedReleaseClaraTest {
	@Test
	fun pairsNavigatesAndExposesEveryNativeSurface() {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		val arguments = InstrumentationRegistry.getArguments()
		val expectedVersionArgument = arguments.getString(ARG_VERSION_NAME)
		val pairingPayloadArgument = arguments.getString(ARG_PAIRING_PAYLOAD)
		assumeTrue(
			"Signed-release acceptance requires the dedicated test-release-clara.sh or test-phone-clara.sh gate",
			expectedVersionArgument != null || pairingPayloadArgument != null,
		)
		val expectedRoute = arguments.getString(ARG_CONNECTION_ROUTE) ?: "CLOUDFLARE"
		val expectedVersion = requireNotNull(expectedVersionArgument)
		val handoffKind = arguments.getString(ARG_HANDOFF_KIND) ?: "call"
		val expectedClockPackage = arguments.getString(ARG_CLOCK_PACKAGE).orEmpty()
		val expectedMessagingPackage = arguments.getString(ARG_MESSAGING_PACKAGE).orEmpty()
		val expectedChatName = String(Base64.decode(requireNotNull(arguments.getString(ARG_CHAT_NAME)), Base64.DEFAULT), Charsets.UTF_8)
		val expectedChatMessage = String(Base64.decode(requireNotNull(arguments.getString(ARG_CHAT_MESSAGE)), Base64.DEFAULT), Charsets.UTF_8)
		require(handoffKind in setOf("call", "message", "timer", "volume", "clipboard", "document"))
		val expectedLabel = "Clara connected"
		val context = instrumentation.context
		val viewerContext = instrumentation.targetContext
		if (handoffKind == "document") {
			viewerContext
				.getSharedPreferences(DocumentViewerActivity.PREFERENCES, android.content.Context.MODE_PRIVATE)
				.edit()
				.clear()
				.commit()
		}
		val audioManager = context.getSystemService(AudioManager::class.java)
		val originalMediaVolume = audioManager.getStreamVolume(AudioManager.STREAM_MUSIC)
		val packageInfo = context.packageManager.getPackageInfo(CLARA_PACKAGE, 0)
		val device = UiDevice.getInstance(instrumentation)
		device.pressHome()
		device.waitForIdle()

		assertEquals(expectedVersion, packageInfo.versionName)
		assertFalse(packageInfo.applicationInfo!!.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0)

		val encoded = requireNotNull(pairingPayloadArgument)
		val payload = String(Base64.decode(encoded, Base64.DEFAULT), Charsets.UTF_8)
		context.startActivity(
			Intent(Intent.ACTION_VIEW, Uri.parse(payload))
				.setPackage(CLARA_PACKAGE)
				.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK),
		)
		allowNotifications(device, context.packageManager)
		assertTrue(device.wait(Until.hasObject(By.descContains("Connectivity: $expectedLabel.")), PAIRING_TIMEOUT_MS))
		openKnownPreviousChat(device, expectedChatName, expectedChatMessage)

		openAndRequire(device, "Calendar", "Agenda")
		openAndRequire(device, "Todos", "Open")
		openAndRequire(device, "Chat", "Message Clara…")
		for ((destination, marker) in DESTINATIONS) {
			openAndRequire(device, destination, marker)
		}
		try {
			confirmHandoff(device, handoffKind, expectedClockPackage, expectedMessagingPackage, audioManager)
		} finally {
			if (handoffKind == "volume") {
				audioManager.setStreamVolume(AudioManager.STREAM_MUSIC, originalMediaVolume, 0)
			}
		}
	}

	private fun confirmHandoff(
		device: UiDevice,
		kind: String,
		expectedClockPackage: String,
		expectedMessagingPackage: String,
		audioManager: AudioManager,
	) {
		device.executeShellCommand("touch $NAVIGATION_DONE_MARKER")
		device.openNotification()
		val title =
			when (kind) {
				"message" -> "Compose message"
				"timer" -> "Start timer"
				"volume" -> "Change volume"
				"clipboard" -> "Copy to clipboard"
				"document" -> "Open document"
				else -> "Prepare call"
			}
		val notificationTitle =
			requireNotNull(device.wait(Until.findObject(By.text(title)), HANDOFF_TIMEOUT_MS)) {
				"Core $kind handoff did not reach the signed app"
			}
		expandNotification(device, notificationTitle)
		val continueAction =
			requireNotNull(device.wait(Until.findObject(By.text("Continue")), SCREEN_TIMEOUT_MS)) {
				"$kind handoff did not expose explicit confirmation"
			}
		clickAction(device, continueAction)
		when (kind) {
			"message" -> {
				require(expectedMessagingPackage.matches(Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")))
				assertTrue(
					"Confirmed handoff did not open Android's messaging application",
					device.wait(Until.hasObject(By.pkg(expectedMessagingPackage)), SCREEN_TIMEOUT_MS),
				)
				assertTrue(
					"Messaging application did not receive Clara's exact draft",
					device.wait(Until.hasObject(By.text("Clara message acceptance")), SCREEN_TIMEOUT_MS),
				)
			}
			"call" ->
				assertTrue(
					"Confirmed handoff did not open Android's dialer",
					device.wait(Until.hasObject(By.pkg("com.google.android.dialer")), SCREEN_TIMEOUT_MS),
				)
			"timer" -> {
				require(expectedClockPackage.matches(Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")))
				val deadline = SystemClock.elapsedRealtime() + SCREEN_TIMEOUT_MS
				var scheduled = false
				while (!scheduled && SystemClock.elapsedRealtime() < deadline) {
					val alarms = device.executeShellCommand("dumpsys alarm")
					val notifications = device.executeShellCommand("dumpsys notification --noredact")
					scheduled = expectedClockPackage in alarms && expectedClockPackage in notifications
					if (!scheduled) SystemClock.sleep(100)
				}
				assertTrue("Confirmed handoff did not start a real Android clock timer", scheduled)
			}
			"volume" -> {
				val stream = AudioManager.STREAM_MUSIC
				val minimum = audioManager.getStreamMinVolume(stream)
				val maximum = audioManager.getStreamMaxVolume(stream)
				val expected = minimum + ((maximum - minimum) * 0.35).roundToInt()
				val deadline = SystemClock.elapsedRealtime() + SCREEN_TIMEOUT_MS
				while (audioManager.getStreamVolume(stream) != expected && SystemClock.elapsedRealtime() < deadline) {
					SystemClock.sleep(100)
				}
				assertEquals("Confirmed handoff did not set the real Android media volume", expected, audioManager.getStreamVolume(stream))
			}
			"clipboard" -> {
				assertTrue(
					"Clipboard review did not open after explicit notification confirmation",
					device.wait(Until.hasObject(By.text("Copy this text to Android?")), SCREEN_TIMEOUT_MS),
				)
				assertTrue(
					"Sensitive clipboard text was not hidden before review",
					device.wait(Until.hasObject(By.text("Sensitive text is hidden until you choose to reveal it.")), SCREEN_TIMEOUT_MS),
				)
				clickAction(device, requireNotNull(device.wait(Until.findObject(By.text("Show text")), SCREEN_TIMEOUT_MS)))
				assertTrue(
					"Clipboard review did not preserve the exact Core text",
					device.wait(Until.hasObject(By.text("  Clara clipboard acceptance\nexact  ")), SCREEN_TIMEOUT_MS),
				)
				clickAction(device, requireNotNull(device.wait(Until.findObject(By.text("Copy")), SCREEN_TIMEOUT_MS)))
				assertTrue(
					"Clipboard review did not close after copying",
					device.wait(Until.gone(By.text("Copy this text to Android?")), SCREEN_TIMEOUT_MS),
				)
			}
			"document" -> {
				assertTrue(
					"Document review did not open after notification confirmation",
					device.wait(Until.hasObject(By.text("Download from Clara?")), SCREEN_TIMEOUT_MS),
				)
				assertTrue(device.wait(Until.hasObject(By.text("release-smoke/document.txt")), SCREEN_TIMEOUT_MS))
				clickAction(device, requireNotNull(device.wait(Until.findObject(By.text("Download securely")), SCREEN_TIMEOUT_MS)))
				val metadataVisible =
					device.wait(Until.hasObject(By.text("text/plain; charset=utf-8 · 42 B")), HANDOFF_TIMEOUT_MS)
				assertTrue(
					"The signed app did not show verified document metadata; visible text: ${visibleText(device)}",
					metadataVisible,
				)
				assertTrue(device.wait(Until.hasObject(By.text("SHA-256 verified")), SCREEN_TIMEOUT_MS))
				clickAction(device, requireNotNull(device.wait(Until.findObject(By.text("Open")), SCREEN_TIMEOUT_MS)))
				val preferences =
					InstrumentationRegistry
						.getInstrumentation()
						.targetContext
						.getSharedPreferences(DocumentViewerActivity.PREFERENCES, android.content.Context.MODE_PRIVATE)
				val deadline = SystemClock.elapsedRealtime() + SCREEN_TIMEOUT_MS
				var chooserSelected = false
				while (preferences.getString(DocumentViewerActivity.RESULT, null) == null && SystemClock.elapsedRealtime() < deadline) {
					if (!chooserSelected) {
						device.findObject(By.text("Clara release smoke"))?.let {
							clickAction(device, it)
							chooserSelected = true
						}
					}
					SystemClock.sleep(100)
				}
				assertEquals(
					"The external viewer did not receive the exact read-only verified URI",
					"ok",
					preferences.getString(DocumentViewerActivity.RESULT, null),
				)
			}
		}
	}

	private fun expandNotification(
		device: UiDevice,
		title: UiObject2,
	) {
		if (device.hasObject(By.text("Continue"))) return
		val start = title.visibleCenter
		val endY = (start.y + device.displayHeight / 4).coerceAtMost(device.displayHeight - 1)
		device.swipe(start.x, start.y, start.x, endY, 20)
		device.waitForIdle()
	}

	private fun allowNotifications(
		device: UiDevice,
		packageManager: PackageManager,
	) {
		if (packageManager.checkPermission(Manifest.permission.POST_NOTIFICATIONS, CLARA_PACKAGE) != PackageManager.PERMISSION_GRANTED) {
			val allowNotifications =
				requireNotNull(device.wait(Until.findObject(By.text("Allow notifications")), PAIRING_TIMEOUT_MS)) {
					"Clara did not show the notification primer after pairing"
				}
			clickAction(device, allowNotifications)
			val systemAllow = requireNotNull(device.wait(Until.findObject(By.text("Allow")), SCREEN_TIMEOUT_MS)) {
				"Android did not show the notification permission prompt"
			}
			clickAction(device, systemAllow)
		}
		val permissionDeadline = SystemClock.elapsedRealtime() + SCREEN_TIMEOUT_MS
		while (
			packageManager.checkPermission(Manifest.permission.POST_NOTIFICATIONS, CLARA_PACKAGE) != PackageManager.PERMISSION_GRANTED &&
			SystemClock.elapsedRealtime() < permissionDeadline
		) {
			SystemClock.sleep(100)
		}
		assertEquals(
			"Notification permission was not granted to the signed app",
			PackageManager.PERMISSION_GRANTED,
			packageManager.checkPermission(Manifest.permission.POST_NOTIFICATIONS, CLARA_PACKAGE),
		)
		device.executeShellCommand("touch $READY_MARKER")
		device.wait(Until.gone(By.text("Stay in the loop")), SCREEN_TIMEOUT_MS)
	}

	private fun openKnownPreviousChat(
		device: UiDevice,
		expectedName: String,
		expectedMessage: String,
	) {
		clickDescription(device, "Open navigation menu")
		device.waitForIdle()
		val chatDescription = "Open chat: $expectedName"
		assertTrue(
			"The known Core conversation did not appear under Chat",
			device.wait(Until.hasObject(By.desc(chatDescription)), SCREEN_TIMEOUT_MS),
		)
		repeat(4) {
			val previousChat = device.findObjects(By.desc(chatDescription)).firstOrNull { clickableTarget(it) != null }
			if (previousChat != null) {
				try {
					clickAction(device, previousChat)
					assertTrue("Previous chat did not open", device.wait(Until.hasObject(By.desc("Chat screen")), SCREEN_TIMEOUT_MS))
					assertTrue("Previous chat input did not load", device.wait(Until.hasObject(By.text("Message Clara…")), SCREEN_TIMEOUT_MS))
					assertTrue(
						"The known Core conversation opened without its cached message",
						device.wait(Until.hasObject(By.text(expectedMessage)), SCREEN_TIMEOUT_MS),
					)
					return
				} catch (_: StaleObjectException) {
					device.waitForIdle()
				}
			}
		}
		throw AssertionError("No inactive previous chat could be opened")
	}

	private fun openAndRequire(
		device: UiDevice,
		destination: String,
		marker: String,
	) {
		clickDescription(device, "Open navigation menu")
		device.waitForIdle()
		clickDrawerDestination(device, destination)
		assertTrue("$destination navigation did not complete", device.wait(Until.hasObject(By.desc("$destination screen")), SCREEN_TIMEOUT_MS))
		val selector =
			when (destination) {
				"Overview" -> By.textContains(marker)
				"Todos" -> By.desc("Add todo")
				else -> By.text(marker)
			}
		assertTrue("$destination did not load", device.wait(Until.hasObject(selector), SCREEN_TIMEOUT_MS))
	}

	private fun clickDescription(
		device: UiDevice,
		description: String,
	) {
		repeat(4) {
			val item = requireNotNull(device.wait(Until.findObject(By.desc(description)), SCREEN_TIMEOUT_MS)) { "Missing action: $description" }
			try {
				clickAction(device, item)
				return
			} catch (_: StaleObjectException) {
				device.waitForIdle()
			}
		}
		throw AssertionError("Could not click action: $description")
	}

	private fun clickDrawerDestination(
		device: UiDevice,
		destination: String,
	) {
		val description = "Navigate to $destination"
		repeat(4) {
			val item = requireNotNull(findDrawerDestination(device, description)) { "Missing navigation destination: $destination" }
			try {
				clickAction(device, item)
				return
			} catch (_: StaleObjectException) {
				device.waitForIdle()
			}
		}
		throw AssertionError("Could not click navigation destination: $destination")
	}

	private fun findDrawerDestination(
		device: UiDevice,
		description: String,
	): UiObject2? {
		val scrollTowardTop = description == "Navigate to Chat"
		repeat(20) { attempt ->
			device.wait(Until.findObject(By.desc(description)), SHORT_TIMEOUT_MS)?.let { item ->
				val bounds = item.visibleBounds
				if (bounds.width() > 0 && bounds.height() > 0 && bounds.centerY() in 1 until device.displayHeight) {
					SystemClock.sleep(DRAWER_STABILITY_MS)
					device.findObject(By.desc(description))?.let { stable ->
						if (stable.visibleBounds == bounds) return stable
					}
				}
			}
			if (attempt % 4 == 3) {
				val startY = if (scrollTowardTop) device.displayHeight / 3 else device.displayHeight * 3 / 4
				val endY = if (scrollTowardTop) device.displayHeight * 3 / 4 else device.displayHeight / 3
				device.swipe(device.displayWidth / 3, startY, device.displayWidth / 3, endY, 20)
				device.waitForIdle()
			}
		}
		return device.findObject(By.desc(description))
	}

	private fun clickAction(
		device: UiDevice,
		item: UiObject2,
	) {
		val target = requireNotNull(clickableTarget(item)) { "No clickable action contains ${item.text}" }
		val center = target.visibleCenter
		device.executeShellCommand("input tap ${center.x} ${center.y}")
	}

	private fun clickableTarget(item: UiObject2): UiObject2? {
		var target = item
		while (!target.isClickable) target = target.parent ?: return null
		return target
	}

	private fun visibleText(device: UiDevice): List<String> =
		device
			.findObjects(By.text(Pattern.compile("(?s).+")))
			.mapNotNull { runCatching { it.text }.getOrNull()?.takeIf(String::isNotBlank) }
			.distinct()

	private companion object {
		const val CLARA_PACKAGE = "clara.app"
		const val READY_MARKER = "/data/local/tmp/clara-release-smoke-ready"
		const val NAVIGATION_DONE_MARKER = "/data/local/tmp/clara-release-smoke-navigation-done"
		const val ARG_PAIRING_PAYLOAD = "pairingPayloadBase64"
		const val ARG_CONNECTION_ROUTE = "expectedConnectionRoute"
		const val ARG_VERSION_NAME = "expectedVersionName"
		const val ARG_HANDOFF_KIND = "handoffKind"
		const val ARG_CLOCK_PACKAGE = "expectedClockPackage"
		const val ARG_MESSAGING_PACKAGE = "expectedMessagingPackage"
		const val ARG_CHAT_NAME = "expectedChatNameBase64"
		const val ARG_CHAT_MESSAGE = "expectedChatMessageBase64"
		const val PAIRING_TIMEOUT_MS = 4 * 60_000L
		const val SCREEN_TIMEOUT_MS = 30_000L
		const val SHORT_TIMEOUT_MS = 250L
		const val DRAWER_STABILITY_MS = 150L
		const val HANDOFF_TIMEOUT_MS = 60_000L
		val DESTINATIONS =
			listOf(
				"Profile" to "Account",
				"Settings" to "Runtime",
				"Connect" to "Clara connection",
				"Diagnostics" to "Runtime",
			)
	}
}
