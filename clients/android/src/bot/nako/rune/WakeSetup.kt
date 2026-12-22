package bot.nako.rune

import android.Manifest
import android.app.Activity
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings

/** On resume, prompt for at most one missing permission. Ask for each only once. */
object WakeSetup {
    private const val REQUEST_CODE = 0x5262

    fun ask(activity: Activity) {
        if (WakeAccount.load(activity) == null) return
        val asked = activity.getSharedPreferences("wake", Context.MODE_PRIVATE)
        fun once(key: String, needed: Boolean, ask: () -> Unit): Boolean {
            if (!needed || asked.getBoolean(key, false)) return false
            asked.edit().putBoolean(key, true).apply()
            return runCatching(ask).isSuccess
        }

        val app = Uri.parse("package:${activity.packageName}")
        val showsNotifications = Build.VERSION.SDK_INT < 33 ||
            activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        val keepsRunning = activity.getSystemService(PowerManager::class.java)
            .isIgnoringBatteryOptimizations(activity.packageName)
        val coversLockScreen = Build.VERSION.SDK_INT < 34 ||
            activity.getSystemService(NotificationManager::class.java).canUseFullScreenIntent()

        once("asked-notifications", !showsNotifications) {
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_CODE)
        } || once("asked-battery", !keepsRunning) {
            activity.startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, app))
        } || once("asked-full-screen", !coversLockScreen) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, app))
        }
    }
}

/** Listens for alarms again after a reboot or an app update. */
class WakeBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        WakeService.sync(context)
    }
}
