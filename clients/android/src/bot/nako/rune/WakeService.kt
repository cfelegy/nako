package bot.nako.rune

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/** The portal this phone is signed in to, read from the settings file the Rust app saves. */
class WakeAccount private constructor(val origin: String, private val cookie: String) {
    fun request(path: String): HttpURLConnection {
        val connection = URL(origin + path).openConnection() as HttpURLConnection
        connection.setRequestProperty("Cookie", cookie)
        connection.setRequestProperty("Origin", origin)
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        return connection
    }

    companion object {
        fun settings(context: Context) = File(context.filesDir, "nako-desktop-rune/config.json")

        /** Null when signed out or when notifications are switched off. */
        fun load(context: Context): WakeAccount? = runCatching {
            val saved = JSONObject(settings(context).readText())
            if (!saved.optBoolean("notifications", true) || saved.isNull("origin") || saved.isNull("cookie")) return null
            WakeAccount(saved.getString("origin"), saved.getString("cookie"))
        }.getOrNull()
    }
}

/** Holds a connection to the portal open for its alarms, which ring the phone, and its chat alerts. */
class WakeService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private val reports = Executors.newSingleThreadExecutor()
    private val retryNow = Semaphore(0)
    private lateinit var alarm: WakeAlarm
    private lateinit var alerts: ChatAlerts
    private var network: Network? = null

    @Volatile private var closed = false
    @Volatile private var connection: HttpURLConnection? = null
    @Volatile private var heardAt = 0L

    private val networks = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            if (this@WakeService.network == network) return
            this@WakeService.network = network
            reconnect()
        }

        override fun onLost(network: Network) {
            if (this@WakeService.network == network) this@WakeService.network = null
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        alarm = WakeAlarm(this)
        alerts = ChatAlerts(this)
        notifications().createNotificationChannel(
            NotificationChannel(LISTENING_CHANNEL, "Connection", NotificationManager.IMPORTANCE_MIN),
        )
        notifications().createNotificationChannel(
            NotificationChannel(WAKE_CHANNEL, "Wake-up alarms", NotificationManager.IMPORTANCE_HIGH).apply {
                // WakeAlarm makes the noise itself, at alarm volume.
                setSound(null, null)
                enableVibration(false)
                setBypassDnd(true)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            },
        )
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
        Thread({ listen() }, "nako-wake").start()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            stayInForeground()
        } catch (e: IllegalStateException) {
            // Android won't let a service start from the background here; opening the app starts it.
            Log.w(TAG, "Could not keep listening", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            stopRinging(WakeReport.Stopped)
        } else if (SystemClock.elapsedRealtime() - heardAt > SILENT_MS) {
            // A sleeping phone would doze off again before it connects.
            alarm.stayAwake()
            reconnect()
        }
        checkAgainLater()
        return START_STICKY
    }

    override fun onDestroy() {
        closed = true
        handler.removeCallbacksAndMessages(null)
        ringing = null
        finishRinging()
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        getSystemService(AlarmManager::class.java).cancel(checkIntent())
        reconnect()
        reports.shutdown()
        super.onDestroy()
    }

    private fun notifications() = getSystemService(NotificationManager::class.java)

    private fun stayInForeground() {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, NakoActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, LISTENING_CHANNEL)
            .setSmallIcon(ChatAlerts.icon(this))
            .setContentTitle("Listening for Nako")
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(LISTENING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        } else {
            startForeground(LISTENING_ID, notification)
        }
    }

    // Listening

    private fun listen() {
        var failures = 0
        while (!closed) {
            val account = WakeAccount.load(this)
            if (account == null) {
                handler.post { stopSelf() }
                return
            }
            val started = SystemClock.elapsedRealtime()
            val allowed = runCatching { stream(account) }.getOrElse { e ->
                Log.i(TAG, "Disconnected: $e")
                true
            }
            if (!allowed) {
                handler.post { stopSelf() }
                return
            }
            if (heardAt >= started) failures = 0
            val wait = minOf(60L, 2L shl minOf(failures++, 5))
            if (!closed && retryNow.tryAcquire(wait, TimeUnit.SECONDS)) failures = 0
            retryNow.drainPermits()
        }
    }

    /** Reads alarms until the connection drops. False when the portal no longer accepts this sign-in. */
    private fun stream(account: WakeAccount): Boolean {
        val http = account.request(WakeApi.wakeStream(WakeStreamQuery(alerts = alerts.last.toString())))
        connection = http
        try {
            http.readTimeout = SILENT_MS.toInt()
            http.setRequestProperty("Accept", "text/event-stream")
            // Compressed, an alarm could sit in a buffer.
            http.setRequestProperty("Accept-Encoding", "identity")
            if (http.responseCode == 401) return false
            http.inputStream.bufferedReader().use { reader ->
                while (!closed) {
                    val line = reader.readLine() ?: break
                    heardAt = SystemClock.elapsedRealtime()
                    if (!line.startsWith("data: ")) continue
                    when (val event = WakeStreamEvent.parse(JSONObject(line.substring(6)))) {
                        is PhoneAlert -> onAlert(account, event)
                        is Wake -> onWake(event)
                    }
                }
            }
            return true
        } finally {
            connection = null
            http.disconnect()
        }
    }

    /** Drops the connection, if there is one, and connects again now. */
    private fun reconnect() {
        val stale = connection
        Thread {
            runCatching { stale?.disconnect() }
            retryNow.release()
        }.start()
    }

    /** Reading timeouts don't run while the phone sleeps, so an alarm wakes it to check the connection. */
    private fun checkAgainLater() {
        getSystemService(AlarmManager::class.java).setAndAllowWhileIdle(
            AlarmManager.ELAPSED_REALTIME_WAKEUP,
            SystemClock.elapsedRealtime() + CHECK_MS,
            checkIntent(),
        )
    }

    private fun checkIntent(): PendingIntent =
        PendingIntent.getForegroundService(this, 1, Intent(this, WakeService::class.java), PendingIntent.FLAG_IMMUTABLE)

    private fun onAlert(account: WakeAccount, alert: PhoneAlert) {
        // The switch may have been flipped since connecting.
        if (WakeAccount.load(this) != null) alerts.show(account.origin, alert)
    }

    // Ringing

    private fun onWake(wake: Wake) {
        // Keeps the phone awake from here until the alarm holds its own lock.
        alarm.stayAwake()
        handler.post {
            if (closed) return@post
            if (wake.state == WakeState.Stopped || wake.state == WakeState.Missed) {
                if (ringing?.id == wake.id) {
                    ringing = null
                    finishRinging()
                }
                return@post
            }
            val (endedId, endedState) = ended()
            when {
                wake.id == endedId && endedState != null -> report(wake.id, endedState)
                ringing?.id != wake.id && WakeAccount.load(this) != null -> ring(wake)
            }
        }
    }

    private fun ring(wake: Wake) {
        // A new alarm starts over, so it lights the screen again.
        if (ringing != null) finishRinging()
        ringing = wake
        alarm.start()
        handler.removeCallbacks(giveUp)
        handler.postDelayed(giveUp, GIVE_UP_MS)
        val screen = PendingIntent.getActivity(
            this, 2, WakeActivity.intent(this), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getForegroundService(
            this, 3, Intent(this, WakeService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE,
        )
        notifications().notify(
            WAKE_ID,
            wakeNotification(wake)
                .setOngoing(true)
                .setContentIntent(screen)
                .setFullScreenIntent(screen, true)
                .addAction(Notification.Action.Builder(null, "Stop", stop).build())
                .build(),
        )
        // With the phone in use Android shows only the notification; this works while the app is open.
        startActivity(WakeActivity.intent(this))
        report(wake.id, WakeReport.Ringing)
    }

    private fun wakeNotification(wake: Wake) = Notification.Builder(this, WAKE_CHANNEL)
        .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
        .setContentTitle(wake.title)
        .setContentText(wake.body)
        .setStyle(Notification.BigTextStyle().bigText(wake.body))
        .setCategory(Notification.CATEGORY_ALARM)
        .setVisibility(Notification.VISIBILITY_PUBLIC)

    private val giveUp = Runnable { stopRinging(WakeReport.Missed) }

    private fun stopRinging(state: WakeReport) {
        val wake = ringing ?: return
        ringing = null
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("ended", "${state.wire} ${wake.id}").apply()
        finishRinging()
        if (state == WakeReport.Missed) notifications().notify(WAKE_ID, wakeNotification(wake).setAutoCancel(true).build())
        report(wake.id, state)
    }

    private fun finishRinging() {
        handler.removeCallbacks(giveUp)
        alarm.stop()
        notifications().cancel(WAKE_ID)
        onStopped?.invoke()
    }

    /** The last alarm that ended on this phone, as (id, state); the portal may not have heard about it. */
    private fun ended(): Pair<String, WakeReport?> {
        val (state, id) = (getSharedPreferences(PREFS, MODE_PRIVATE).getString("ended", null) ?: " ").split(" ")
        return id to WakeReport.entries.firstOrNull { it.wire == state }
    }

    private fun report(id: String, state: WakeReport) {
        reports.execute {
            for (attempt in 0 until 5) {
                val sent = runCatching {
                    val http = (WakeAccount.load(this) ?: return@execute).request(WakeApi.reportWake(id))
                    try {
                        http.requestMethod = "POST"
                        http.doOutput = true
                        http.setRequestProperty("Content-Type", "application/json")
                        http.outputStream.use { it.write(ReportWake(state).toJson().toString().toByteArray()) }
                        http.responseCode == 200
                    } finally {
                        http.disconnect()
                    }
                }.getOrElse { e ->
                    Log.w(TAG, "Could not report ${state.wire}: $e")
                    false
                }
                if (sent || closed) return@execute
                SystemClock.sleep(2_000)
            }
        }
    }

    companion object {
        private const val TAG = "NakoWake"
        private const val PREFS = "wake"
        private const val LISTENING_CHANNEL = "wake-connection"
        private const val WAKE_CHANNEL = "wake"
        private const val LISTENING_ID = 1
        private const val WAKE_ID = 2
        const val ACTION_STOP = "bot.nako.rune.STOP_WAKE"

        /** The portal sends something every 45 seconds; longer than this means the connection is dead. */
        private const val SILENT_MS = 120_000L
        private const val CHECK_MS = 10 * 60_000L
        private const val GIVE_UP_MS = 10 * 60_000L

        /** The alarm ringing now. Main thread only. */
        var ringing: Wake? = null
            private set

        /** Called on the main thread when the alarm stops, so its screen can close. */
        var onStopped: (() -> Unit)? = null

        /** Listen for alarms and chat alerts when signed in with notifications enabled. Stop otherwise. */
        fun sync(context: Context) {
            val intent = Intent(context, WakeService::class.java)
            try {
                if (WakeAccount.load(context) != null) context.startForegroundService(intent) else context.stopService(intent)
            } catch (e: IllegalStateException) {
                Log.w(TAG, "Could not start listening", e)
            }
        }

        fun stopAlarm(context: Context) {
            context.startForegroundService(Intent(context, WakeService::class.java).setAction(ACTION_STOP))
        }
    }
}
