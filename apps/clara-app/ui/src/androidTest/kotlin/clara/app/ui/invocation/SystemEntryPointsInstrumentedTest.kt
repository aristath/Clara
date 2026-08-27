package clara.app.ui.invocation

import android.app.StatusBarManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ShortcutManager
import android.service.quicksettings.TileService
import android.widget.FrameLayout
import android.widget.TextView
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import clara.app.ui.MainActivity
import clara.app.ui.R
import clara.app.ui.assistant.QuickSettingsTileRequest
import clara.app.ui.assistant.quickSettingsTileRequest
import clara.app.ui.tile.QuickPromptTileService
import clara.app.ui.widget.ClaraActionsWidgetProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class SystemEntryPointsInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<Context>()

	@Test
	fun launcherPublishesEveryPromisedActionWithAnExplicitClaraIntent() {
		val shortcuts = context.getSystemService(ShortcutManager::class.java).manifestShortcuts
		val expected =
			mapOf(
				"new_chat" to ClaraInvocationActions.NEW_CHAT,
				"quick_prompt" to ClaraInvocationActions.QUICK_PROMPT,
				"quick_todo" to ClaraInvocationActions.QUICK_TODO,
				"agenda" to ClaraInvocationActions.AGENDA,
				"status" to ClaraInvocationActions.STATUS,
			)

		assertEquals(expected.keys, shortcuts.map { it.id }.toSet())
		for (shortcut in shortcuts) {
			val target = requireNotNull(shortcut.intents).single()
			assertEquals(expected.getValue(shortcut.id), target.action)
			assertEquals(context.packageName, target.component?.packageName)
			assertEquals(MainActivity::class.java.name, target.component?.className)
		}
	}

	@Test
	fun actionsWidgetRendersAndRoutesAllFiveActions() {
		val root = ClaraActionsWidgetProvider.buildRemoteViews(context).apply(context, FrameLayout(context))
		val labels =
			mapOf(
				R.id.action_new_chat to "New chat",
				R.id.action_quick_prompt to "Prompt",
				R.id.action_quick_todo to "Todo",
				R.id.action_agenda to "Agenda",
				R.id.action_status to "Status",
			)
		for ((viewId, label) in labels) assertEquals(label, root.findViewById<TextView>(viewId).text.toString())
		assertEquals(labels.keys, ClaraActionsWidgetProvider.actions.map { it.viewId }.toSet())
		assertEquals(
			ClaraInvocationActions.QUICK_TODO,
			ClaraActionsWidgetProvider.activityIntent(context, ClaraInvocationActions.QUICK_TODO).action,
		)
	}

	@Test
	fun quickSettingsTileIsProtectedAndOpensTheProductionQuickPromptAction() {
		val component = ComponentName(context, QuickPromptTileService::class.java)
		val info = context.packageManager.getServiceInfo(component, PackageManager.ComponentInfoFlags.of(0))
		assertTrue(info.exported)
		assertEquals("android.permission.BIND_QUICK_SETTINGS_TILE", info.permission)
		assertEquals(ClaraInvocationActions.QUICK_PROMPT, QuickPromptTileService.activityIntent(context).action)
		assertTrue(
			context.packageManager
				.queryIntentServices(
					android.content.Intent(TileService.ACTION_QS_TILE).setPackage(context.packageName),
					PackageManager.ResolveInfoFlags.of(0),
				).any { it.serviceInfo.name == QuickPromptTileService::class.java.name },
		)
		assertEquals(
			QuickSettingsTileRequest.ALREADY_ADDED,
			quickSettingsTileRequest(StatusBarManager.TILE_ADD_REQUEST_RESULT_TILE_ALREADY_ADDED),
		)
	}

	@Test
	fun androidOffersClaraForEveryPromisedShareAndSelectedTextType() {
		val packageManager = context.packageManager
		for (mimeType in listOf("text/plain", "text/uri-list", "image/png", "audio/ogg", "application/pdf", "text/vcard")) {
			val matches =
				packageManager.queryIntentActivities(
					Intent(Intent.ACTION_SEND).setType(mimeType).setPackage(context.packageName),
					PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
				)
			assertTrue("Clara is not offered for $mimeType", matches.any { it.activityInfo.name == MainActivity::class.java.name })
		}
		val textActions =
			packageManager.queryIntentActivities(
				Intent(Intent.ACTION_PROCESS_TEXT).setType("text/plain").setPackage(context.packageName),
				PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
			)
		assertTrue(textActions.any { it.activityInfo.name == "clara.app.ui.AskClara" })
		val todoShares =
			packageManager.queryIntentActivities(
				Intent(Intent.ACTION_SEND).setType("text/plain").setPackage(context.packageName),
				PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
			)
		assertTrue(todoShares.any { it.activityInfo.name == QuickTodoShareActivity::class.java.name })
	}
}
