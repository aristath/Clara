package clara.app.ui.assistant

import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService

/** Lightweight, always-available Android role entry point. Heavy work stays in the session service. */
class ClaraVoiceInteractionService : VoiceInteractionService() {
	private var systemReady = false
	private var pendingSessionArgs: Bundle? = null

	override fun onReady() {
		super.onReady()
		systemReady = true
		showPendingSession()
	}

	override fun onShutdown() {
		systemReady = false
		pendingSessionArgs = null
		super.onShutdown()
	}

	override fun onStartCommand(
		intent: android.content.Intent?,
		flags: Int,
		startId: Int,
	): Int {
		if (intent?.action == ACTION_SHOW_SESSION) {
			pendingSessionArgs = Bundle(intent.extras ?: Bundle.EMPTY)
			showPendingSession()
		}
		return START_NOT_STICKY
	}

	private fun showPendingSession() {
		if (!systemReady) return
		val args = pendingSessionArgs ?: return
		runCatching {
			showSession(args, VoiceInteractionSession.SHOW_WITH_ASSIST)
			pendingSessionArgs = null
		}
	}

	companion object {
		internal const val ACTION_SHOW_SESSION = "clara.app.action.SHOW_ASSISTANT_SESSION"
	}
}

class ClaraVoiceInteractionSessionService : VoiceInteractionSessionService() {
	override fun onNewSession(args: Bundle?): VoiceInteractionSession = ClaraVoiceInteractionSession(this)
}
