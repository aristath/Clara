package clara.app.ui.assistant

import android.app.Activity
import android.os.Bundle
import android.view.WindowManager
import android.widget.TextView

class AssistFixtureActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		if (intent.getBooleanExtra(EXTRA_SECURE, false)) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
		setContentView(
			TextView(this).apply {
				text = intent.getStringExtra(EXTRA_TEXT).orEmpty()
				textSize = 22f
				setPadding(32, 32, 32, 32)
			},
		)
	}

	companion object {
		const val EXTRA_TEXT = "fixture.text"
		const val EXTRA_SECURE = "fixture.secure"
	}
}
