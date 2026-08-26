package clara.app.ui.assistant

import android.Manifest
import android.app.role.RoleManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.service.voice.VoiceInteractionService
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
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

		assertEquals(Manifest.permission.BIND_VOICE_INTERACTION, entry.permission)
		assertEquals("${context.packageName}:assistant_entry", entry.processName)
		assertEquals(context.packageName, session.processName)
		entry.loadXmlMetaData(packageManager, VoiceInteractionService.SERVICE_META_DATA).use { parser ->
			assertNotNull(parser)
		}
		val roles = context.getSystemService(RoleManager::class.java)
		assertTrue(roles.isRoleAvailable(RoleManager.ROLE_ASSISTANT))
	}
}
