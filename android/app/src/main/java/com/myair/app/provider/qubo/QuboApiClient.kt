package com.myair.app.provider.qubo

import android.util.Base64
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets

class QuboApiException(message: String, val httpStatus: Int? = null) : IOException(message)

/**
 * Qubo cloud REST client. Endpoint/header shapes verified against selvakk2k/qubopy
 * (qubopy/auth.py, qubopy/client.py) — see QuboConstants.kt. Plain HttpsURLConnection with the
 * platform's default trust manager: no certificate pinning defeat, no custom TrustManager, no
 * cleartext fallback. Every call here authenticates as the signed-in Qubo account, exactly like
 * the official app would.
 *
 * [deviceId] is a random UUID generated once by the caller and persisted alongside the session
 * (see QuboProvider) — it only labels this MyAir install in "Logged In Devices" in the Qubo app,
 * the same way qubopy generates and persists its own `Source-Device-Id`.
 */
class QuboApiClient(
    private var tokens: QuboTokens?,
    private val deviceId: String,
    private val onTokensRefreshed: (QuboTokens) -> Unit,
) {

    /** Diagnostic only: the verbatim last shadow response body per device UUID, so the UI can
     * show real troubleshooting data if no field could be parsed from it (see getDeviceShadow). */
    private val lastShadowRawText = mutableMapOf<String, String>()
    fun lastShadowRaw(deviceUuid: String): String? = lastShadowRawText[deviceUuid]

    private fun connection(path: String, method: String): HttpURLConnection {
        val url = URL(QuboConstants.BASE_URL + path)
        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = 15000
        conn.readTimeout = 15000
        conn.setRequestProperty("Content-Type", "application/json")
        conn.setRequestProperty("App-Id", QuboConstants.APP_ID)
        conn.setRequestProperty("Source", "Android")
        conn.setRequestProperty("Source-Device-Id", deviceId)
        return conn
    }

    private fun authedConnection(path: String, method: String): HttpURLConnection {
        val t = tokens ?: throw QuboApiException("Not signed in to Qubo.")
        val conn = connection(path, method)
        conn.setRequestProperty("Authorization", "Bearer ${t.accessToken}")
        conn.setRequestProperty("Token-Type", "USER")
        conn.setRequestProperty("User-UUID", t.userUuid)
        conn.setRequestProperty("Subscriber-Key", t.accessToken)
        return conn
    }

    private fun writeBody(conn: HttpURLConnection, body: JSONObject) {
        conn.doOutput = true
        conn.outputStream.use { it.write(body.toString().toByteArray(StandardCharsets.UTF_8)) }
    }

    private fun readBody(conn: HttpURLConnection): Pair<Int, String> {
        try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() } ?: ""
            return code to text
        } finally {
            conn.disconnect()
        }
    }

    // ------------------------------------------------------------ auth

    suspend fun loginWithEmail(email: String, password: String): QuboTokens = withContext(Dispatchers.IO) {
        val conn = connection(QuboConstants.loginEmailPath(), "POST")
        conn.setRequestProperty("Source", "USER")
        conn.setRequestProperty("Token-Type", "USER")
        writeBody(conn, JSONObject().apply {
            put("username", email); put("email", email); put("password", password)
            put("deviceAttribute", "MyAir")
        })
        val (code, text) = readBody(conn)
        if (code != 200) throw QuboApiException(describeError(code, text), code)
        val data = JSONObject(text)
        val access = data.optString("accessToken", null) ?: data.optString("token", null)
            ?: throw QuboApiException("Qubo login response had no access token.")
        val userUuid = data.optString("uuid", null) ?: data.optString("userUUID", null)
            ?: throw QuboApiException("Qubo login response had no account id.")
        val t = QuboTokens(access, data.optString("refreshToken", null), userUuid, jwtExpiry(access))
        tokens = t
        t
    }

    private suspend fun refresh(): QuboTokens = withContext(Dispatchers.IO) {
        val t = tokens ?: throw QuboApiException("Not signed in to Qubo.")
        val rt = t.refreshToken ?: throw QuboApiException("Session expired; please sign in to Qubo again.")
        val conn = connection(QuboConstants.authRefreshPath(userUuid = t.userUuid), "POST")
        conn.setRequestProperty("Authorization", "Bearer ${t.accessToken}")
        conn.setRequestProperty("Subscriber-Key", t.accessToken)
        conn.setRequestProperty("User-UUID", t.userUuid)
        conn.setRequestProperty("Token-Type", "USER")
        writeBody(conn, JSONObject().apply { put("accessToken", t.accessToken); put("refreshToken", rt) })
        val (code, text) = readBody(conn)
        if (code != 200) { tokens = null; throw QuboApiException("Qubo session refresh rejected; please sign in again.", code) }
        val data = JSONObject(text)
        val access = data.optString("accessToken", null) ?: throw QuboApiException("Refresh response had no access token.")
        val newT = QuboTokens(access, data.optString("refreshToken", rt), t.userUuid, jwtExpiry(access))
        tokens = newT
        onTokensRefreshed(newT)
        newT
    }

    /** Runs [block] once, and once more after a token refresh if the first attempt was rejected as unauthenticated. */
    private suspend fun <T> withAuth(block: suspend () -> T): T {
        val t = tokens
        if (t != null && t.expiresAtEpochSeconds > 0 && t.expiresAtEpochSeconds - nowSeconds() < 300 && t.refreshToken != null) {
            try {
                refresh()
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                // Preserve the original request error; a failed proactive refresh is retried
                // through the normal 401 path below if Qubo rejects the access token.
            }
        }
        return try {
            block()
        } catch (e: QuboApiException) {
            if (e.httpStatus == 401 && tokens?.refreshToken != null) { refresh(); block() } else throw e
        }
    }

    /**
     * Ask an HPH purifier to publish a fresh PM2.5 sample. Qubo's documented protocol
     * requires the aqiRefresh MQTT command; a REST shadow read alone can return stale data.
     * Returns true only when an aqiStatus monitor event is observed after the command.
     */
    suspend fun requestPm25Refresh(device: QuboDeviceInfo): Boolean = withAuth {
        val active = tokens ?: throw QuboApiException("Not signed in to Qubo.")
        QuboMqttAqiRefresh.request(
            accessToken = active.accessToken,
            userUuid = active.userUuid,
            unitUuid = device.unitUuid,
            deviceUuid = device.deviceUuid,
        )
    }

    // ------------------------------------------------------------ discovery

    /**
     * Qubo's REST gateway returns either a bare JSON array, or a JSON object with the list
     * under "data" (sometimes "units"/"devices"). qubopy's own client.py handles both shapes
     * defensively (`get_units`/`get_devices_for_unit`) because even its author could not
     * confirm which one the server sends — so this does the same, rather than assuming one
     * shape and silently returning "no devices" if the other one comes back.
     */
    private fun extractArray(text: String, vararg objectKeys: String): JSONArray {
        val trimmed = text.trim()
        if (trimmed.startsWith("[")) return JSONArray(trimmed)
        if (trimmed.startsWith("{")) {
            val obj = JSONObject(trimmed)

            fun findArray(container: JSONObject, depth: Int = 0): JSONArray? {
                if (depth > 2) return null
                for (key in objectKeys) {
                    container.optJSONArray(key)?.let { return it }
                    container.optJSONObject(key)?.let { nested ->
                        findArray(nested, depth + 1)?.let { return it }
                        if (listOf("unitUUID", "uuid", "unitId", "deviceUUID", "deviceId")
                                .any { nested.has(it) && !nested.isNull(it) }) {
                            return JSONArray().put(nested)
                        }
                    }
                }
                return null
            }

            return findArray(obj) ?: JSONArray().put(obj)
        }
        return JSONArray()
    }

    private fun nullableBoolean(o: JSONObject, vararg keys: String): Boolean? {
        for (key in keys) {
            if (!o.has(key) || o.isNull(key)) continue
            return when (val value = o.opt(key)) {
                is Boolean -> value
                is Number -> value.toInt() != 0
                is String -> when (value.trim().lowercase()) {
                    "true", "1", "online", "on" -> true
                    "false", "0", "offline", "off" -> false
                    else -> null
                }
                else -> null
            }
        }
        return null
    }

    suspend fun getUnits(): List<String> = withAuth {
        withContext(Dispatchers.IO) {
            val conn = authedConnection(QuboConstants.unitsPath(), "GET")
            val (code, text) = readBody(conn)
            if (code != 200) throw QuboApiException(describeError(code, text), code)
            val arr = extractArray(text, "data", "units")
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                o.optString("unitUUID", null) ?: o.optString("uuid", null) ?: o.optString("unitId", null)
            }
        }
    }

    suspend fun getDevicesForUnit(unitUuid: String): List<QuboDeviceInfo> = withAuth {
        withContext(Dispatchers.IO) {
            val conn = authedConnection(QuboConstants.unitDevicesPath(unitUuid = unitUuid), "GET")
            val (code, text) = readBody(conn)
            if (code != 200) throw QuboApiException(describeError(code, text), code)
            val arr = extractArray(text, "data", "devices")
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val uuid = o.optString("deviceUUID", null) ?: o.optString("deviceId", null) ?: o.optString("uuid", null) ?: return@mapNotNull null
                QuboDeviceInfo(
                    deviceUuid = uuid,
                    name = o.optString("deviceName", o.optString("name", "Qubo Device")),
                    model = o.optString("deviceModel", o.optString("model", o.optString("aModelNo", ""))),
                    deviceType = o.optString("deviceType", o.optString("type", "")),
                    unitUuid = unitUuid,
                    entityUuid = o.optString("entityUUID", o.optString("entityId", uuid)),
                    // Missing/invalid online flags are unknown, never assumed online.
                    isOnline = nullableBoolean(o, "isOnline", "online"),
                )
            }
        }
    }

    /**
     * Qubo's v2 shadow endpoint requires BOTH query parameters: `serviceName` and
     * `attributeName`. A service-only request is rejected by the gateway with HTTP 400
     * ("Required String parameter 'attributeName' is not present"). Read known HPH purifier
     * attributes independently so an unavailable optional attribute cannot discard other readings.
     * Attribute names match the HPH fields used by qubopy: power, speed, state, PM25 and percentage.
     */
    suspend fun getDeviceShadow(deviceUuid: String): QuboShadow = withAuth {
        withContext(Dispatchers.IO) {
            val serviceAttributes = listOf(
                "lcSwitchControl" to "power",
                "fanSpeedControl" to "speed",
                "fanControlMode" to "state",
                "aqiStatus" to "PM25",
                "filterReset" to "percentage",
                "childLockControl" to "state",
            )
            val reported = linkedMapOf<String, Any?>()
            val rawResponses = JSONObject()
            val failures = mutableListOf<QuboApiException>()

            // Keep successful results when an optional attribute fails; bound latency by the
            // slowest independent request rather than issuing six sequential 15s calls.
            val responses = coroutineScope {
                serviceAttributes.map { (serviceName, attributeName) ->
                    async(Dispatchers.IO) {
                        Triple(serviceName, attributeName, runCatching {
                            val encodedService = java.net.URLEncoder.encode(serviceName, StandardCharsets.UTF_8.name())
                            val encodedAttribute = java.net.URLEncoder.encode(attributeName, StandardCharsets.UTF_8.name())
                            val path = QuboConstants.deviceShadowV2Path(deviceUuid = deviceUuid) +
                                "?serviceName=$encodedService&attributeName=$encodedAttribute"
                            val conn = authedConnection(path, "GET")
                            readBody(conn)
                        })
                    }
                }.awaitAll()
            }

            for ((serviceName, attributeName, result) in responses) {
                val response = result.getOrNull()
                if (response == null) {
                    val cause = result.exceptionOrNull()
                    if (cause is kotlinx.coroutines.CancellationException) throw cause
                    val failure = QuboApiException(
                        "Qubo $serviceName/$attributeName request failed: " +
                            (cause?.message ?: cause?.javaClass?.simpleName ?: "unknown network error"),
                    )
                    failures += failure
                    rawResponses.put("$serviceName.$attributeName", JSONObject().put("error", failure.message))
                    continue
                }

                val (code, body) = response
                if (code != 200) {
                    val failure = QuboApiException(
                        "Qubo $serviceName/$attributeName: ${describeError(code, body)}",
                        code,
                    )
                    // A 401 may be repaired by withAuth's single refresh/retry. Other errors
                    // remain local to this attribute so successful sibling readings survive.
                    if (code == 401) throw failure
                    failures += failure
                    rawResponses.put("$serviceName.$attributeName", JSONObject().put("error", failure.message))
                    continue
                }

                val parsedBody: Any = try {
                    JSONObject(body)
                } catch (_: Exception) {
                    body
                }
                rawResponses.put("$serviceName.$attributeName", parsedBody)
                mergeShadowResponse(body, serviceName, reported)
            }

            lastShadowRawText[deviceUuid] = rawResponses.toString()
            if (rawResponses.length() == failures.size) {
                val first = failures.firstOrNull()
                if (first != null) {
                    val uniqueErrors = failures.mapNotNull { it.message }.distinct()
                    throw QuboApiException(
                        "Qubo returned no readable purifier services. " + uniqueErrors.joinToString("; "),
                        first.httpStatus,
                    )
                }
            }
            reported
        }
    }
    /**
     * Accept both Qubo shadow payloads seen in the community client (services[] and legacy
     * state.reported) and a single-service response returned by a serviceName-filtered request.
     */
    private fun mergeShadowResponse(
        text: String,
        requestedService: String,
        reported: MutableMap<String, Any?>,
    ) {
        val trimmed = text.trim()
        if (trimmed.isEmpty() || !trimmed.startsWith("{")) return
        val root = try {
            JSONObject(trimmed)
        } catch (_: Exception) {
            return
        }
        val payload = root.optJSONObject("data") ?: root

        // Qubo's filtered v2 endpoint can return the exact record shape:
        // {"lcSwitchControl.power":{"attributeValue":"on","attributeName":"power",
        //  "serviceName":"lcSwitchControl","timestamp":...}}
        // Older parser versions only looked for a nested "value" property and silently
        // discarded attributeValue, which made a successful response look empty.
        fun valueFrom(raw: Any?): Any? {
            if (raw !is JSONObject) return raw?.takeUnless { it == JSONObject.NULL }
            val value = when {
                raw.has("attributeValue") -> raw.opt("attributeValue")
                raw.has("value") -> raw.opt("value")
                else -> null
            }
            return value?.takeUnless { it == JSONObject.NULL }
        }

        fun mergeAttributes(serviceName: String, attributes: JSONObject) {
            val keys = attributes.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val value = valueFrom(attributes.opt(key))
                if (value != null) reported["${serviceName}_$key"] = value
            }
        }

        val services = payload.optJSONArray("services")
        if (services != null) {
            for (i in 0 until services.length()) {
                val service = services.optJSONObject(i) ?: continue
                val name = service.optString("service", requestedService)
                val attributes = service.optJSONObject("attributes") ?: continue
                mergeAttributes(name, attributes)
            }
        }

        // Some filtered responses return one service object rather than services[].
        val singleService = payload.optString("service", requestedService)
        payload.optJSONObject("attributes")?.let { mergeAttributes(singleService, it) }
        payload.optJSONObject(requestedService)?.optJSONObject("attributes")?.let {
            mergeAttributes(requestedService, it)
        }

        // The current v2 response is keyed by "serviceName.attributeName". Also accept
        // a single unkeyed attribute record containing its own serviceName/attributeName.
        val payloadKeys = payload.keys()
        while (payloadKeys.hasNext()) {
            val key = payloadKeys.next()
            if (key == "data" || key == "services" || key == "attributes" ||
                key == "state" || key == "reported" || key == requestedService
            ) continue
            val raw = payload.opt(key) as? JSONObject ?: continue
            val serviceName = raw.optString("serviceName", "")
            val attributeName = raw.optString("attributeName", "")
            val dotted = key.lastIndexOf('.')
            val resolvedService = serviceName.ifBlank {
                if (dotted > 0) key.substring(0, dotted) else ""
            }
            val resolvedAttribute = attributeName.ifBlank {
                if (dotted > 0 && dotted < key.lastIndex) key.substring(dotted + 1) else ""
            }
            if (resolvedService.isNotBlank() && resolvedAttribute.isNotBlank()) {
                val value = valueFrom(raw)
                if (value != null) reported["${resolvedService}_${resolvedAttribute}"] = value
            }
        }

        // Also accept a response that is itself one attribute record (without a dotted key).
        val directService = payload.optString("serviceName", "")
        val directAttribute = payload.optString("attributeName", "")
        if (directService.isNotBlank() && directAttribute.isNotBlank()) {
            val value = valueFrom(payload)
            if (value != null) reported["${directService}_${directAttribute}"] = value
        }

        // Legacy shadow responses store flat values under state.reported or reported.
        val state = payload.optJSONObject("state")
        val legacyReported = state?.optJSONObject("reported") ?: payload.optJSONObject("reported")
        if (legacyReported != null) {
            val keys = legacyReported.keys()
            while (keys.hasNext()) {
                val key = keys.next()
                val value = valueFrom(legacyReported.opt(key))
                if (value != null) reported[key] = value
            }
        }
    }

    /** PUT {instanceId, serviceName, attributeName, attributeValue} to the shadow/attribute route —
     * the exact envelope QuboAirPurifier.set_* calls use (qubopy/devices/purifier.py, base.py write_attribute). */
    suspend fun setShadowAttribute(device: QuboDeviceInfo, serviceName: String, attributeName: String, value: String): Unit = withAuth {
        withContext(Dispatchers.IO) {
            val conn = authedConnection(
                QuboConstants.updateShadowAttributePath(unitUuid = device.unitUuid, entityUuid = device.entityUuid, deviceUuid = device.deviceUuid),
                "PUT",
            )
            writeBody(conn, JSONObject().apply {
                put("instanceId", 0); put("serviceName", serviceName); put("attributeName", attributeName); put("attributeValue", value)
            })
            val (code, text) = readBody(conn)
            if (code !in 200..299) throw QuboApiException(describeError(code, text), code)
        }
    }

    private fun describeError(code: Int, text: String): String = try {
        val o = JSONObject(text)
        val msg = o.optString("message", o.optString("errorMessage", null))
        val err = o.optString("code", o.optString("error", null))
        when {
            !msg.isNullOrBlank() && !err.isNullOrBlank() -> "Qubo API error (HTTP $code: $err — $msg)"
            !msg.isNullOrBlank() -> "Qubo API error (HTTP $code: $msg)"
            else -> "Qubo API error (HTTP $code)"
        }
    } catch (e: Exception) { "Qubo API error (HTTP $code)" }

    private fun jwtExpiry(token: String): Long = try {
        val parts = token.split(".")
        val payload = String(Base64.decode(parts[1].replace('-', '+').replace('_', '/'), Base64.DEFAULT), StandardCharsets.UTF_8)
        JSONObject(payload).optLong("exp", nowSeconds() + 86400)
    } catch (e: Exception) { nowSeconds() + 86400 }

    private fun nowSeconds(): Long = System.currentTimeMillis() / 1000
}
