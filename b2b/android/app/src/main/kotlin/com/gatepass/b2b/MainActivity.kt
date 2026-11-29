package com.gatepass.b2b

import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity

class MainActivity : FlutterActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Channel used by push notifications (server sends channel_id "gatepass_default").
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel("gatepass_default") == null) {
                nm.createNotificationChannel(
                    NotificationChannel("gatepass_default", "Orders & updates", NotificationManager.IMPORTANCE_HIGH).apply {
                        description = "Seller orders, payments and event news"
                    }
                )
            }
        }
    }
}
