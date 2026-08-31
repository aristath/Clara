package clara.app.ui.assistant

import android.Manifest
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.speech.RecognitionService
import android.service.voice.VoiceInteractionService
import android.util.Base64
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.core.app.ApplicationProvider
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import clara.app.system.pipe.BoxEndpoint
import clara.app.system.service.DataSyncService
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

class AssistantRoleInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Test
	fun manifestDeclaresAnEligibleAssistantAndSeparateLightweightEntryProcess() {
		val packageManager = context.packageManager
		val entry =
			packageManager.getServiceInfo(
				ComponentName(context, ClaraVoiceInteractionService::class.java),
				PackageManager.ComponentInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
			)
		val session =
			packageManager.getServiceInfo(
				ComponentName(context, ClaraVoiceInteractionSessionService::class.java),
				PackageManager.ComponentInfoFlags.of(0),
			)
		val recognition =
			packageManager.getServiceInfo(
				ComponentName(context, ClaraRecognitionService::class.java),
				PackageManager.ComponentInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
			)
		val settings =
			packageManager.getActivityInfo(
				ComponentName(context, AssistantSettingsActivity::class.java),
				PackageManager.ComponentInfoFlags.of(0),
			)
		val voiceAssist =
			packageManager.queryIntentActivities(
				Intent(VoiceAssistActivity.ACTION_VOICE_ASSIST).setPackage(context.packageName),
				PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
			)

		assertEquals(Manifest.permission.BIND_VOICE_INTERACTION, entry.permission)
		assertEquals("${context.packageName}:assistant_entry", entry.processName)
		assertEquals(context.packageName, session.processName)
		assertEquals("android.permission.BIND_SPEECH_RECOGNITION_SERVICE", recognition.permission)
		assertEquals("${context.packageName}:assistant_speech", recognition.processName)
		assertTrue(RecognitionService::class.java.isAssignableFrom(ClaraRecognitionService::class.java))
		assertTrue(settings.exported)
		assertTrue(voiceAssist.any { it.activityInfo.name == VoiceAssistActivity::class.java.name })
		entry.loadXmlMetaData(packageManager, VoiceInteractionService.SERVICE_META_DATA).use { parser ->
			assertNotNull(parser)
			while (parser.eventType != org.xmlpull.v1.XmlPullParser.START_TAG) parser.next()
			val namespace = "http://schemas.android.com/apk/res/android"
			assertEquals(ClaraVoiceInteractionSessionService::class.java.name, parser.getAttributeValue(namespace, "sessionService"))
			assertEquals(ClaraRecognitionService::class.java.name, parser.getAttributeValue(namespace, "recognitionService"))
			assertEquals(AssistantSettingsActivity::class.java.name, parser.getAttributeValue(namespace, "settingsActivity"))
		}
		val resolvedRecognizers =
			packageManager.queryIntentServices(
				Intent(RecognitionService.SERVICE_INTERFACE).setPackage(context.packageName),
				PackageManager.ResolveInfoFlags.of(PackageManager.GET_META_DATA.toLong()),
			)
		assertTrue(resolvedRecognizers.any { it.serviceInfo.name == ClaraRecognitionService::class.java.name })
		val roles = context.getSystemService(RoleManager::class.java)
		assertTrue(roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT))
	}

	@Test
	fun emulatorCanSelectAndInvokeClaraAsTheRealAndroidAssistant() {
		val instrumentation = InstrumentationRegistry.getInstrumentation()
		val device = UiDevice.getInstance(instrumentation)
		assumeTrue(device.executeShellCommand("getprop ro.kernel.qemu").trim() == "1")
		val role = RoleManager.ROLE_ASSISTANT
		val userId = device.executeShellCommand("am get-current-user").trim().toInt()
		val previous =
			device.executeShellCommand("cmd role get-role-holders --user $userId $role")
				.lineSequence()
				.map(String::trim)
				.filter(String::isNotEmpty)
				.toList()
		try {
			DataSyncService.unpair(context)
			DataSyncService.savePairing(
				context = context,
				boxPubkeyB64 = Base64.encodeToString(ByteArray(32) { (it + 1).toByte() }, Base64.NO_WRAP),
				user = "assistant-test",
				endpoint = BoxEndpoint("wss://clara.example.invalid/api/pipe/ws", "user-1", "token_12345678901234567890"),
			)
			device.executeShellCommand("cmd role clear-role-holders --user $userId $role")
			val addResult = device.executeShellCommand("cmd role add-role-holder --user $userId $role ${context.packageName}")
			assertFalse(addResult, addResult.contains("Exception", ignoreCase = true))
			val component = ComponentName(context, ClaraVoiceInteractionService::class.java)
			assertTrue(
				"Android did not activate Clara's voice-interaction service",
				device.wait({ VoiceInteractionService.isActiveService(context, component) }, 8_000),
			)
			val configured = device.executeShellCommand("settings get secure voice_interaction_service").trim()
			assertEquals(component, ComponentName.unflattenFromString(configured))
			val fixture = ComponentName(instrumentation.context.packageName, AssistFixtureActivity::class.java.name).flattenToString()
			val visibleText = "VISIBLE_ASSIST_${System.nanoTime()}"
			val visibleStart =
				device.executeShellCommand(
					"am start -W -n $fixture --es ${AssistFixtureActivity.EXTRA_TEXT} $visibleText --ez ${AssistFixtureActivity.EXTRA_SECURE} false",
				)
			assertFalse(visibleStart, visibleStart.contains("Error", ignoreCase = true))
			assertTrue(device.wait(Until.hasObject(By.text(visibleText)), 5_000))
			device.pressKeyCode(219)
			assertTrue(
				"The Android assistant gesture did not display Clara",
				device.wait(Until.hasObject(By.pkg(context.packageName)), 8_000),
			)
			assertTrue(device.hasObject(By.text("Clara")))
			assertTrue(device.wait(Until.hasObject(By.desc("Expand screen context")), 5_000))
			device.findObject(By.desc("Expand screen context")).click()
			val contextVisible = device.wait(Until.hasObject(By.textContains(visibleText)), 5_000)
			assertTrue(
				"Android assist text was not delivered to Clara; visible=${device.findObjects(By.pkg(context.packageName)).mapNotNull { it.text }.filter(String::isNotBlank)}",
				contextVisible,
			)
			device.pressBack()
			val voiceAssistStart =
				device.executeShellCommand(
					"am start -W -a ${VoiceAssistActivity.ACTION_VOICE_ASSIST} -p ${context.packageName}",
				)
			assertFalse(voiceAssistStart, voiceAssistStart.contains("Error", ignoreCase = true))
			assertTrue(
				"Android's global voice-assist activity contract did not route to the selected Clara session",
				device.wait(Until.hasObject(By.pkg(context.packageName)), 8_000),
			)
			assertTrue(device.hasObject(By.text("Clara")))
			device.pressBack()
			val secureText = "FLAG_SECURE_${System.nanoTime()}"
			val secureStart =
				device.executeShellCommand(
					"am start -W -n $fixture --es ${AssistFixtureActivity.EXTRA_TEXT} $secureText --ez ${AssistFixtureActivity.EXTRA_SECURE} true",
				)
			assertFalse(secureStart, secureStart.contains("Error", ignoreCase = true))
			device.pressKeyCode(219)
			assertTrue(device.wait(Until.hasObject(By.pkg(context.packageName)), 8_000))
			device.findObject(By.desc("Expand screen context"))?.click()
			assertFalse("FLAG_SECURE content leaked into assistant context", device.hasObject(By.textContains(secureText)))
			device.pressBack()
		} finally {
			DataSyncService.unpair(context)
			device.executeShellCommand("cmd role clear-role-holders --user $userId $role")
			previous.forEach { holder -> device.executeShellCommand("cmd role add-role-holder --user $userId $role $holder") }
		}
	}

	@Test
	fun assistantSettingsGearTargetsPhoneAccess() {
		val intent = assistantSettingsIntent(context)
		assertEquals(clara.app.ui.MainActivity::class.java.name, intent.component?.className)
		assertEquals("SETTINGS", intent.getStringExtra(clara.app.ui.MainActivity.EXTRA_DESTINATION))
		assertEquals("PHONE", intent.getStringExtra(clara.app.ui.MainActivity.EXTRA_SETTINGS_SECTION))
	}
}
