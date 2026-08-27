package clara.release.smoke

import android.app.Activity
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/** Separate-UID UI used by the host-driven real AccessibilityService acceptance gate. */
class AccessibilityFixtureActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		val result = TextView(this).apply { text = "Waiting for Clara" }
		val action =
			Button(this).apply {
				text = "Perform reviewed action"
				setOnClickListener {
					getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean("clicked", true).commit()
					text = "Action received"
					Handler(Looper.getMainLooper()).postDelayed(
						{
							result.text = "Complete"
							result.contentDescription = "Reviewed action complete"
						},
						3_000,
					)
				}
			}
		setContentView(
			LinearLayout(this).apply {
				orientation = LinearLayout.VERTICAL
				gravity = Gravity.CENTER
				setPadding(48, 48, 48, 48)
				addView(action)
				addView(result)
			},
		)
	}

	companion object {
		private const val PREFS = "accessibility-fixture"
	}
}
