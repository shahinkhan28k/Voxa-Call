package com.claro.app.notifications

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.RingtoneManager
import android.os.Build
import androidx.core.app.NotificationCompat
import com.claro.app.MainActivity
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class ClaroFirebaseMessagingService : FirebaseMessagingService() {

    override fun onMessageReceived(message: RemoteMessage) {
        val isCall = message.data["type"] == "incoming_call"
        val callId = message.data["callId"].orEmpty()
        val title = message.notification?.title ?: message.data["title"] ?: if (isCall) "Incoming Voxa Call" else "Voxa"
        val body = message.notification?.body ?: message.data["body"] ?: "New private activity"
        val channelId = if (isCall) "voxa_calls" else "voxa_messages"

        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                channelId,
                if (isCall) "Voxa HD Calls" else "Voxa Messages",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                enableVibration(true)
                if (isCall) {
                    setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), null)
                }
            }
            manager.createNotificationChannel(channel)
        }

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (callId.isNotEmpty()) putExtra("callId", callId)
        }
        val pendingIntent = PendingIntent.getActivity(
            this,
            callId.hashCode(),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.stat_sys_phone_call)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(if (isCall) NotificationCompat.CATEGORY_CALL else NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(pendingIntent)
            .setAutoCancel(!isCall)
            .setOngoing(isCall)

        if (isCall) {
            builder.setFullScreenIntent(pendingIntent, true)
        }

        manager.notify(if (callId.isNotEmpty()) callId.hashCode() else System.currentTimeMillis().toInt(), builder.build())
    }
}
