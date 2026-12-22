// Generated from portal/server/contracts/devices.ts by bun run contracts. Do not edit.
package bot.nako.rune

import java.net.URLEncoder
import org.json.JSONException
import org.json.JSONObject

enum class AlertKind(val wire: String) {
    Alert("alert"),
    ;

    companion object {
        fun parse(v: Any?): AlertKind = text(v).let { w -> entries.firstOrNull { it.wire == w } ?: throw JSONException("Unknown AlertKind: $w") }
    }
}

data class PhoneAlert(
    val kind: AlertKind,
    val id: Long,
    val session: String,
    val title: String,
    val body: String,
) : WakeStreamEvent {
    override fun toJson(): JSONObject = JSONObject().apply {
        put("kind", kind.wire)
        put("id", id)
        put("session", session)
        put("title", title)
        put("body", body)
    }

    companion object {
        fun parse(v: Any?): PhoneAlert = obj(v).let { o ->
            PhoneAlert(
                kind = AlertKind.parse(o.get("kind")),
                id = integer(o.get("id")),
                session = nonEmpty(o.get("session")),
                title = text(o.get("title")),
                body = text(o.get("body")),
            )
        }
    }
}

data class ReportWake(
    val state: WakeReport,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("state", state.wire)
    }

    companion object {
        fun parse(v: Any?): ReportWake = obj(v).let { o ->
            ReportWake(
                state = WakeReport.parse(o.get("state")),
            )
        }
    }
}

data class Wake(
    val id: String,
    val title: String,
    val body: String,
    val state: WakeState,
    val sentAt: Long,
) : WakeStreamEvent {
    override fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("title", title)
        put("body", body)
        put("state", state.wire)
        put("sent_at", sentAt)
    }

    companion object {
        fun parse(v: Any?): Wake = obj(v).let { o ->
            Wake(
                id = nonEmpty(o.get("id")),
                title = text(o.get("title")),
                body = text(o.get("body")),
                state = WakeState.parse(o.get("state")),
                sentAt = integer(o.get("sent_at")),
            )
        }
    }
}

enum class WakeReport(val wire: String) {
    Ringing("ringing"),
    Missed("missed"),
    Stopped("stopped"),
    ;

    companion object {
        fun parse(v: Any?): WakeReport = text(v).let { w -> entries.firstOrNull { it.wire == w } ?: throw JSONException("Unknown WakeReport: $w") }
    }
}

enum class WakeState(val wire: String) {
    Sent("sent"),
    Ringing("ringing"),
    Missed("missed"),
    Stopped("stopped"),
    ;

    companion object {
        fun parse(v: Any?): WakeState = text(v).let { w -> entries.firstOrNull { it.wire == w } ?: throw JSONException("Unknown WakeState: $w") }
    }
}

/** Untagged: the first variant that decodes wins. */
sealed interface WakeStreamEvent {
    fun toJson(): JSONObject

    companion object {
        fun parse(v: Any?): WakeStreamEvent =
            runCatching { PhoneAlert.parse(v) }.getOrNull() ?:
            runCatching { Wake.parse(v) }.getOrNull() ?:
            throw JSONException("Unknown WakeStreamEvent")
    }
}

data class WakeStreamQuery(
    val alerts: String? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        alerts?.let { put("alerts", it) }
    }

    companion object {
        fun parse(v: Any?): WakeStreamQuery = obj(v).let { o ->
            WakeStreamQuery(
                alerts = if (!o.has("alerts")) null else text(o.get("alerts")),
            )
        }
    }
}

/** Paths of the wake endpoints, with query and path segments encoded. */
object WakeApi {
    /** GET. */
    fun wakeStream(query: WakeStreamQuery): String {
        val path = "/api/wake/stream"
        val params = mutableListOf<String>()
        query.alerts?.let { params += "alerts=" + segment(it) }
        return if (params.isEmpty()) path else path + "?" + params.joinToString("&")
    }

    /** POST, body ReportWake. */
    fun reportWake(id: String): String {
        return "/api/wake/${segment(id)}"
    }
}

private fun obj(v: Any?): JSONObject = v as? JSONObject ?: throw JSONException("Expected an object")
private fun text(v: Any?): String = v as? String ?: throw JSONException("Expected a string")
private fun nonEmpty(v: Any?): String = text(v).ifEmpty { throw JSONException("Expected a nonempty string") }
private fun integer(v: Any?): Long {
    val n = v as? Number ?: throw JSONException("Expected an integer")
    val d = n.toDouble()
    if (d != Math.floor(d) || Math.abs(d) >= 9007199254740992.0) throw JSONException("Expected a safe integer")
    return n.toLong()
}
private fun segment(v: String): String = URLEncoder.encode(v, "UTF-8")
