package com.myair.app.provider.qubo

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.eclipse.paho.client.mqttv3.IMqttDeliveryToken
import org.eclipse.paho.client.mqttv3.MqttCallback
import org.eclipse.paho.client.mqttv3.MqttClient
import org.eclipse.paho.client.mqttv3.MqttConnectOptions
import org.eclipse.paho.client.mqttv3.MqttMessage
import org.eclipse.paho.client.mqttv3.persist.MemoryPersistence
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLSocketFactory

/**
 * Requests a fresh HPH purifier PM2.5 sample through Qubo's documented MQTT command channel.
 *
 * Uses a unique client ID (never the phone's Qubo Source-Device-Id), TLS certificate
 * verification, and subscribes only to this device's aqiStatus monitor topic. It never
 * subscribes to /control, whose messages can contain unrelated sensitive session data.
 */
internal object QuboMqttAqiRefresh {
    private const val BROKER_URI = "ssl://mqtt.platform.quboworld.com:8883"
    private const val EVENT_TIMEOUT_SECONDS = 10L

    suspend fun request(
        accessToken: String,
        userUuid: String,
        unitUuid: String,
        deviceUuid: String,
    ): Boolean = withContext(Dispatchers.IO) {
        require(accessToken.isNotBlank() && userUuid.isNotBlank())
        require(unitUuid.isNotBlank() && deviceUuid.isNotBlank())

        val clientId = "myair_${UUID.randomUUID().toString().replace("-", "").take(20)}"
        val topic = "/monitor/$unitUuid/$deviceUuid/aqiStatus"
        val commandTopic = "/control/$unitUuid/$deviceUuid/aqiRefresh"
        val eventReceived = CountDownLatch(1)
        val client = MqttClient(BROKER_URI, clientId, MemoryPersistence())

        try {
            client.setCallback(object : MqttCallback {
                override fun connectionLost(cause: Throwable?) = Unit

                override fun messageArrived(receivedTopic: String?, message: MqttMessage?) {
                    if (receivedTopic == topic && message?.payload?.isNotEmpty() == true) {
                        eventReceived.countDown()
                    }
                }

                override fun deliveryComplete(token: IMqttDeliveryToken?) = Unit
            })

            val options = MqttConnectOptions().apply {
                isCleanSession = true
                userName = userUuid
                password = accessToken.toCharArray()
                connectionTimeout = 12
                keepAliveInterval = 20
                socketFactory = SSLSocketFactory.getDefault() as SSLSocketFactory
            }
            client.connect(options)
            client.subscribe(topic, 0)

            val payload = JSONObject().put(
                "command",
                JSONObject().put(
                    "devices",
                    JSONObject()
                        .put("deviceUUID", deviceUuid)
                        .put("handleName", userUuid)
                        .put(
                            "services",
                            JSONObject().put(
                                "aqiRefresh",
                                JSONObject().put(
                                    "commands",
                                    JSONObject().put(
                                        "refresh",
                                        JSONObject().put("instanceId", 0).put("parameters", JSONObject()),
                                    ),
                                ),
                            ),
                        ),
                ),
            ).toString()

            // QoS 1 waits for the broker's publish acknowledgement before returning.
            client.publish(commandTopic, MqttMessage(payload.toByteArray(Charsets.UTF_8)).apply { qos = 1 })
            eventReceived.await(EVENT_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        } finally {
            runCatching { if (client.isConnected) client.disconnect(1000) }
            runCatching { client.close() }
        }
    }
}
