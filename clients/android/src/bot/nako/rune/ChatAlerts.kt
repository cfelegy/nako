package bot.nako.rune

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri

/** Shows the portal's chat alerts as notifications that open their chat. */
class ChatAlerts(private val context: Context) {
    private val notifications = context.getSystemService(NotificationManager::class.java)
    private val prefs = context.getSharedPreferences("alerts", Context.MODE_PRIVATE)

    /** The last alert this phone got, so the portal can send the ones it missed. */
    val last: Long get() = prefs.getLong("last", 0)

    init {
        notifications.createNotificationChannel(
            NotificationChannel(CHANNEL, "Chats", NotificationManager.IMPORTANCE_HIGH),
        )
    }

    fun show(origin: String, alert: PhoneAlert) {
        val session = alert.session
        val body = alert.body
        val open = Intent(Intent.ACTION_VIEW, Uri.parse("$origin/#/c/${Uri.encode(session)}"), context, NakoActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE)
        val notification = builder(alert.title, body, tap)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .build()
        // One per chat: a newer alert replaces the older one.
        notifications.notify(session, ID, notification)
        // Android bundles several by itself, and tapping its bundle opens no chat. This one opens the newest.
        val bundle = builder(alert.title, body, tap)
            .setGroupSummary(true)
            .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
            .build()
        notifications.notify(BUNDLE_ID, bundle)
        prefs.edit().putLong("last", alert.id).apply()
    }

    private fun builder(title: String, body: String, tap: PendingIntent) = Notification.Builder(context, CHANNEL)
        .setSmallIcon(icon(context))
        .setContentTitle(title)
        .setContentText(body)
        .setContentIntent(tap)
        .setAutoCancel(true)
        .setCategory(Notification.CATEGORY_MESSAGE)
        .setGroup(CHANNEL)

    companion object {
        private const val CHANNEL = "chats"
        private const val ID = 3
        private const val BUNDLE_ID = 4

        /** The build makes no R class, so the icon is looked up by name. */
        fun icon(context: Context): Int =
            context.resources.getIdentifier("ic_notification", "drawable", context.packageName)
    }
}
