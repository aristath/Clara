package clara.app.ui.invocation

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import clara.app.ui.MainActivity

/** Dedicated Android share target that opens a durable, prefilled Clara Todo draft. */
class QuickTodoShareActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		startActivity(todoIntent(intent))
		finish()
	}

	internal fun todoIntent(source: Intent): Intent =
		Intent(this, MainActivity::class.java).apply {
			action = ClaraInvocationActions.QUICK_TODO
			type = source.type
			clipData = source.clipData
			putExtra(Intent.EXTRA_TEXT, source.getCharSequenceExtra(Intent.EXTRA_TEXT))
			putExtra(Intent.EXTRA_SUBJECT, source.getStringExtra(Intent.EXTRA_SUBJECT))
			addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
		}
}
