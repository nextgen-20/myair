package com.myair.app.automation

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.myair.app.MyAirApp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.DayOfWeek
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.UUID
import java.util.concurrent.TimeUnit

/**
 * Phone-side Qubo automations. The community Qubo protocol reference does not document
 * cloud schedule/timer endpoints, so these are durable Android WorkManager jobs that issue
 * ordinary authenticated Qubo power commands at the requested time.
 */
object QuboAutomationStore {
    private const val PREFS = "myair_qubo_automations"
    private const val SCHEDULES = "schedules"
    private const val TIMERS = "timers"

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun schedules(context: Context): JSONArray = runCatching {
        JSONArray(prefs(context).getString(SCHEDULES, "[]"))
    }.getOrElse { JSONArray() }
    private fun timers(context: Context): JSONObject = runCatching {
        JSONObject(prefs(context).getString(TIMERS, "{}"))
    }.getOrElse { JSONObject() }

    fun listSchedules(context: Context): String = schedules(context).toString()
    fun listTimers(context: Context): String = timers(context).toString()

    fun saveSchedule(context: Context, json: String): String {
        val item = JSONObject(json)
        val id = item.optString("id").ifBlank { UUID.randomUUID().toString() }
        val deviceId = item.getString("deviceId")
        val hour = item.getInt("hour")
        val minute = item.getInt("minute")
        val days = item.getJSONArray("days")
        require(hour in 0..23 && minute in 0..59 && days.length() in 1..7)
        val normalizedDays = JSONArray()
        val seen = mutableSetOf<Int>()
        for (i in 0 until days.length()) {
            val day = days.getInt(i)
            require(day in 0..6)
            if (seen.add(day)) normalizedDays.put(day)
        }
        val saved = JSONObject()
            .put("id", id)
            .put("deviceId", deviceId)
            .put("hour", hour)
            .put("minute", minute)
            .put("days", normalizedDays)
            .put("on", item.getBoolean("on"))
            .put("enabled", item.optBoolean("enabled", true))
        val all = schedules(context)
        val updated = JSONArray()
        for (i in 0 until all.length()) {
            val old = all.optJSONObject(i) ?: continue
            if (old.optString("id") != id) updated.put(old)
        }
        updated.put(saved)
        check(prefs(context).edit().putString(SCHEDULES, updated.toString()).commit())
        WorkManager.getInstance(context).cancelUniqueWork(scheduleWork(id))
        if (saved.optBoolean("enabled")) enqueueNextSchedule(context, saved, ExistingWorkPolicy.REPLACE)
        return saved.toString()
    }

    fun deleteSchedule(context: Context, id: String): Boolean {
        val all = schedules(context)
        val updated = JSONArray()
        for (i in 0 until all.length()) {
            val item = all.optJSONObject(i) ?: continue
            if (item.optString("id") != id) updated.put(item)
        }
        val changed = updated.length() != all.length()
        if (changed) prefs(context).edit().putString(SCHEDULES, updated.toString()).commit()
        WorkManager.getInstance(context).cancelUniqueWork(scheduleWork(id))
        return changed
    }

    fun setTimer(context: Context, deviceId: String, durationMinutes: Int): String {
        require(durationMinutes in 1..1440)
        val id = UUID.randomUUID().toString()
        val endAt = System.currentTimeMillis() + TimeUnit.MINUTES.toMillis(durationMinutes.toLong())
        val timer = JSONObject().put("id", id).put("deviceId", deviceId)
            .put("endAt", endAt).put("durationMinutes", durationMinutes)
        val all = timers(context)
        all.put(deviceId, timer)
        check(prefs(context).edit().putString(TIMERS, all.toString()).commit())
        WorkManager.getInstance(context).cancelUniqueWork(timerWork(deviceId))
        enqueue(context, timerWork(deviceId), "timer", id, deviceId, endAt, ExistingWorkPolicy.REPLACE)
        return timer.toString()
    }

    fun cancelTimer(context: Context, deviceId: String): Boolean {
        val all = timers(context)
        val existed = all.has(deviceId)
        all.remove(deviceId)
        if (existed) prefs(context).edit().putString(TIMERS, all.toString()).commit()
        WorkManager.getInstance(context).cancelUniqueWork(timerWork(deviceId))
        return existed
    }

    internal fun scheduleById(context: Context, id: String): JSONObject? {
        val all = schedules(context)
        for (i in 0 until all.length()) {
            val item = all.optJSONObject(i) ?: continue
            if (item.optString("id") == id && item.optBoolean("enabled", true)) return item
        }
        return null
    }

    internal fun timerByDevice(context: Context, deviceId: String): JSONObject? =
        timers(context).optJSONObject(deviceId)

    internal fun completeTimer(context: Context, deviceId: String, id: String) {
        val all = timers(context)
        if (all.optJSONObject(deviceId)?.optString("id") == id) {
            all.remove(deviceId)
            prefs(context).edit().putString(TIMERS, all.toString()).commit()
        }
    }

    internal fun enqueueNextSchedule(context: Context, item: JSONObject, policy: ExistingWorkPolicy = ExistingWorkPolicy.REPLACE) {
        val next = nextOccurrence(item) ?: return
        enqueue(context, scheduleWork(item.getString("id")), "schedule", item.getString("id"),
            item.getString("deviceId"), next.toInstant().toEpochMilli(), policy)
    }

    private fun nextOccurrence(item: JSONObject): ZonedDateTime? {
        val days = item.getJSONArray("days")
        val allowed = (0 until days.length()).map { days.getInt(it) }.toSet()
        val now = ZonedDateTime.now(ZoneId.systemDefault())
        for (offset in 0..7) {
            val date = now.toLocalDate().plusDays(offset.toLong())
            val candidate = date.atTime(item.getInt("hour"), item.getInt("minute")).atZone(now.zone)
            val jsDay = candidate.dayOfWeek.value % 7 // Sunday=0, Monday=1, ... Saturday=6
            if (jsDay in allowed && candidate.isAfter(now.plusSeconds(5))) return candidate
        }
        return null
    }

    private fun enqueue(
        context: Context, uniqueName: String, kind: String, id: String, deviceId: String,
        atMillis: Long, policy: ExistingWorkPolicy,
    ) {
        val delay = (atMillis - System.currentTimeMillis()).coerceAtLeast(0)
        val request = OneTimeWorkRequestBuilder<QuboAutomationWorker>()
            .setInputData(Data.Builder().putString("kind", kind).putString("id", id)
                .putString("deviceId", deviceId).build())
            .setInitialDelay(delay, TimeUnit.MILLISECONDS)
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .addTag("myair-qubo-automation")
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork(uniqueName, policy, request)
    }

    private fun scheduleWork(id: String) = "qubo-schedule-$id"
    private fun timerWork(deviceId: String) = "qubo-timer-$deviceId"

    fun restore(context: Context) {
        val allSchedules = schedules(context)
        for (i in 0 until allSchedules.length()) {
            val item = allSchedules.optJSONObject(i) ?: continue
            if (item.optBoolean("enabled", true)) enqueueNextSchedule(context, item, ExistingWorkPolicy.KEEP)
        }
        val allTimers = timers(context)
        val keys = allTimers.keys()
        while (keys.hasNext()) {
            val deviceId = keys.next()
            val timer = allTimers.optJSONObject(deviceId) ?: continue
            enqueue(context, timerWork(deviceId), "timer", timer.optString("id"), deviceId,
                timer.optLong("endAt"), ExistingWorkPolicy.KEEP)
        }
    }
}

class QuboAutomationWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val kind = inputData.getString("kind") ?: return@withContext Result.failure()
        val id = inputData.getString("id") ?: return@withContext Result.failure()
        val deviceId = inputData.getString("deviceId") ?: return@withContext Result.failure()
        val app = applicationContext as MyAirApp
        val provider = app.quboProvider

        if (kind == "schedule" && QuboAutomationStore.scheduleById(applicationContext, id) == null) {
            return@withContext Result.success()
        }
        if (kind == "timer" && QuboAutomationStore.timerByDevice(applicationContext, deviceId)?.optString("id") != id) {
            return@withContext Result.success()
        }

        try {
            provider.refresh()
            val shouldTurnOn = if (kind == "schedule") {
                QuboAutomationStore.scheduleById(applicationContext, id)?.optBoolean("on") ?: return@withContext Result.success()
            } else false
            val outcome = provider.setPower(deviceId, shouldTurnOn)
            if (!outcome.accepted || !outcome.confirmed) return@withContext Result.retry()

            if (kind == "timer") {
                QuboAutomationStore.completeTimer(applicationContext, deviceId, id)
            } else {
                QuboAutomationStore.scheduleById(applicationContext, id)?.let {
                    QuboAutomationStore.enqueueNextSchedule(applicationContext, it)
                }
            }
            Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
