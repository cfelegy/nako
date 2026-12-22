package bot.nako.rune

import android.app.Activity
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.database.Cursor
import android.net.Uri
import android.os.FileObserver
import android.os.ParcelFileDescriptor
import android.widget.Toast
import java.io.File
import java.io.FileNotFoundException

private const val APK_TYPE = "application/vnd.android.package-archive"
private val updateUri = Uri.parse("content://bot.nako.rune.update/update.apk")

/** Only a tap on Update writes the request. Staging a download never opens the installer. */
@Suppress("DEPRECATION")
class AppUpdate(private val activity: Activity) : FileObserver(activity.cacheDir.path, CLOSE_WRITE) {
    override fun onEvent(event: Int, path: String?) {
        if (path != "install.request") return
        val request = File(activity.cacheDir, path)
        val version = runCatching { request.readText() }.getOrNull() ?: return
        request.delete()
        val apk = File(activity.cacheDir, "install.apk")
        val pm = activity.packageManager
        val ready = runCatching {
            // A later automatic download can replace update.apk during the permission prompt.
            File(activity.cacheDir, "update.apk").copyTo(apk, overwrite = true)
            val update = pm.getPackageArchiveInfo(apk.path, PackageManager.GET_SIGNATURES)
            val installed = pm.getPackageInfo(activity.packageName, PackageManager.GET_SIGNATURES)
            update != null && update.packageName == installed.packageName &&
                update.versionName == version && update.versionCode >= installed.versionCode &&
                !update.signatures.isNullOrEmpty() && update.signatures.contentEquals(installed.signatures)
        }.getOrDefault(false)
        activity.runOnUiThread {
            if (activity.isDestroyed || activity.isFinishing) return@runOnUiThread
            if (!ready) {
                Toast.makeText(activity, "Can't verify this update. Check again.", Toast.LENGTH_LONG).show()
                return@runOnUiThread
            }
            // Android handles the per-source permission, confirmation and cancellation.
            val install = Intent(Intent.ACTION_VIEW)
                .setDataAndType(updateUri, APK_TYPE)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            runCatching { activity.startActivity(install) }.onFailure {
                Toast.makeText(activity, "Couldn't open the Android installer", Toast.LENGTH_LONG).show()
            }
        }
    }
}

/** Grant the installer read access to the verified APK, never the rest of the cache. */
class UpdateProvider : ContentProvider() {
    override fun onCreate() = true
    override fun getType(uri: Uri) = if (uri == updateUri) APK_TYPE else null

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (uri != updateUri || mode != "r") throw FileNotFoundException()
        return ParcelFileDescriptor.open(File(context!!.cacheDir, "install.apk"), ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun query(uri: Uri, projection: Array<out String>?, selection: String?,
                       selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
    override fun insert(uri: Uri, values: ContentValues?): Uri? = null
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?) = 0
}
