package bot.nako.rune

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.util.Log

/** The noise and shaking of an alarm, both as alarms so silent mode doesn't mute them. */
class WakeAlarm(private val context: Context) {
    private val vibrator = context.getSystemService(Vibrator::class.java)
    private val audio = context.getSystemService(AudioManager::class.java)
    private val wakeLock = context.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "nako:wake")
        .apply { setReferenceCounted(false) }
    private val alarmUse = AudioAttributes.Builder()
        .setUsage(AudioAttributes.USAGE_ALARM)
        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
        .build()
    private var ringing = false
    private var player: MediaPlayer? = null
    private var tone: ToneGenerator? = null
    private var volumeBefore: Int? = null

    fun stayAwake() {
        wakeLock.acquire(if (ringing) RING_LOCK_MS else 10_000L)
    }

    fun start() {
        wakeLock.acquire(RING_LOCK_MS)
        vibrate()
        if (ringing) return
        ringing = true
        runCatching { makeNoise() }.onFailure { Log.w("NakoWake", "No alarm sound", it) }
    }

    fun stop() {
        ringing = false
        vibrator.cancel()
        player?.release()
        player = null
        tone?.release()
        tone = null
        volumeBefore?.let { before -> runCatching { audio.setStreamVolume(AudioManager.STREAM_ALARM, before, 0) } }
        volumeBefore = null
        if (wakeLock.isHeld) wakeLock.release()
    }

    private fun vibrate() {
        val effect = VibrationEffect.createWaveform(longArrayOf(0, 900, 200), intArrayOf(0, 255, 0), 0)
        if (Build.VERSION.SDK_INT >= 33) {
            vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM))
        } else {
            @Suppress("DEPRECATION")
            vibrator.vibrate(effect, alarmUse)
        }
    }

    private fun makeNoise() {
        if (volumeBefore == null) {
            val before = audio.getStreamVolume(AudioManager.STREAM_ALARM)
            runCatching {
                audio.setStreamVolume(AudioManager.STREAM_ALARM, audio.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0)
                volumeBefore = before
            }
        }
        val played = listOf(RingtoneManager.TYPE_ALARM, RingtoneManager.TYPE_RINGTONE).any { type ->
            val sound = RingtoneManager.getActualDefaultRingtoneUri(context, type)
            sound != null && runCatching { play(sound) }.isSuccess
        }
        // No alarm sound or ringtone is set, or neither opens.
        if (!played) {
            tone = ToneGenerator(AudioManager.STREAM_ALARM, ToneGenerator.MAX_VOLUME)
                .apply { startTone(ToneGenerator.TONE_CDMA_EMERGENCY_RINGBACK) }
        }
    }

    private fun play(sound: Uri) {
        val next = MediaPlayer()
        try {
            next.setAudioAttributes(alarmUse)
            next.setDataSource(context, sound)
            next.isLooping = true
            next.prepare()
            next.start()
            player = next
        } catch (e: Exception) {
            next.release()
            throw e
        }
    }

    private companion object {
        const val RING_LOCK_MS = 11 * 60_000L
    }
}
