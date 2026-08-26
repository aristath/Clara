package clara.app.ui.assistant

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Bundle
import clara.app.ui.MainActivity
import clara.app.ui.navigation.AppDestination
import clara.app.ui.screens.SettingsSection

/** Opens Clara's phone-access controls from Android's assistant settings gear. */
class AssistantSettingsActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		startActivity(assistantSettingsIntent(this))
		finish()
	}
}

internal fun assistantSettingsIntent(context: Context): Intent =
	Intent(context, MainActivity::class.java)
		.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
		.putExtra(MainActivity.EXTRA_DESTINATION, AppDestination.SETTINGS.name)
		.putExtra(MainActivity.EXTRA_SETTINGS_SECTION, SettingsSection.PHONE.name)
