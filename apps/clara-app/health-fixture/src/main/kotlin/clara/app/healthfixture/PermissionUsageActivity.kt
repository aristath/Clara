package clara.app.healthfixture

import android.app.Activity
import android.os.Bundle

/** Required Health Connect disclosure target for this non-user-facing test data origin. */
class PermissionUsageActivity : Activity() {
	override fun onCreate(savedInstanceState: Bundle?) {
		super.onCreate(savedInstanceState)
		finish()
	}
}
