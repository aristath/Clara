package clara.app.ui.assistant

import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.os.Bundle
import android.service.voice.VoiceInteractionService

/**
 * Bridges hardware/headset voice-assist keys into Android's selected assistant session.
 *
 * Some devices dispatch their assistant gesture through the active VoiceInteractionService,
 * while dedicated voice keys launch ACTION_VOICE_ASSIST. This no-display activity normalizes the
 * latter through the active Clara service so both paths receive the same system-managed session.
 */
class VoiceAssistActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		val service = ComponentName(this, ClaraVoiceInteractionService::class.java)
		if (VoiceInteractionService.isActiveService(this, service)) {
			runCatching {
				startService(
					Intent(this, ClaraVoiceInteractionService::class.java)
						.setAction(ClaraVoiceInteractionService.ACTION_SHOW_SESSION),
				)
			}
		}
		finish()
	}

	companion object {
		const val ACTION_VOICE_ASSIST = "android.intent.action.VOICE_ASSIST"
	}
}
