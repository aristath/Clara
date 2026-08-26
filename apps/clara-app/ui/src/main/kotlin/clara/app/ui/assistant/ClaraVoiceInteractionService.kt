package clara.app.ui.assistant

import android.os.Bundle
import android.service.voice.VoiceInteractionService
import android.service.voice.VoiceInteractionSession
import android.service.voice.VoiceInteractionSessionService

/** Lightweight, always-available Android role entry point. Heavy work stays in the session service. */
class ClaraVoiceInteractionService : VoiceInteractionService()

class ClaraVoiceInteractionSessionService : VoiceInteractionSessionService() {
	override fun onNewSession(args: Bundle?): VoiceInteractionSession = ClaraVoiceInteractionSession(this)
}
