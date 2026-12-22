package bot.nako.rune

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/** The alarm's screen, shown over the lock screen until the alarm stops. */
class WakeActivity : Activity() {
    private lateinit var heading: TextView
    private lateinit var message: TextView
    private val close: () -> Unit = { finish() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (WakeService.ringing == null) {
            finish()
            return
        }
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT < 27) {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
            )
        }
        setContentView(layout())
        show()
        WakeService.onStopped = close
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        show()
    }

    override fun onDestroy() {
        if (WakeService.onStopped === close) WakeService.onStopped = null
        super.onDestroy()
    }

    private fun show() {
        val wake = WakeService.ringing ?: return finish()
        heading.text = wake.title
        message.text = wake.body
    }

    private fun layout(): LinearLayout {
        fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()
        heading = TextView(this).apply {
            textSize = 32f
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
        }
        message = TextView(this).apply {
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(Color.rgb(0xec, 0xec, 0xef))
        }
        val stop = Button(this).apply {
            text = "Stop"
            isAllCaps = false
            textSize = 24f
            typeface = Typeface.DEFAULT_BOLD
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.rgb(0xfd, 0x28, 0x94))
                cornerRadius = dp(20).toFloat()
            }
            setOnClickListener { WakeService.stopAlarm(this@WakeActivity) }
        }
        val wide = LinearLayout.LayoutParams.MATCH_PARENT
        val fit = LinearLayout.LayoutParams.WRAP_CONTENT
        val text = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            addView(heading, LinearLayout.LayoutParams(wide, fit))
            addView(message, LinearLayout.LayoutParams(wide, fit).apply { topMargin = dp(16) })
        }
        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(0x09, 0x09, 0x0b))
            setPadding(dp(24), dp(48), dp(24), dp(64))
            addView(text, LinearLayout.LayoutParams(wide, 0, 1f))
            addView(stop, LinearLayout.LayoutParams(wide, dp(96)))
        }
    }

    companion object {
        fun intent(context: Context): Intent =
            Intent(context, WakeActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
