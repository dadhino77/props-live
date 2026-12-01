package com.propslive.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import java.time.ZonedDateTime;

/** Réveil avant le coup d'envoi, conseils du soir à 22 h, redémarrage du téléphone, mise à jour de l'appli. */
public class EventReceiver extends BroadcastReceiver {
    static final String ACTION_WAKE = "com.propslive.app.WAKE";
    static final String ACTION_TIPS = "com.propslive.app.TIPS";
    static final int TIPS_HOUR = 22;

    @Override
    public void onReceive(Context c, Intent intent) {
        String action = intent.getAction();
        if (ACTION_TIPS.equals(action)) {
            PendingResult pr = goAsync();
            new Thread(() -> {
                try {
                    Engine.tipsNotify(c);
                } finally {
                    scheduleTips(c); // et demain soir
                    pr.finish();
                }
            }).start();
            return;
        }
        if (ACTION_WAKE.equals(action)) LiveService.start(c);
        else {
            LiveService.kick(c);
            scheduleTips(c); // redémarrage du téléphone ou mise à jour de l'appli
        }
        PropsWidget.updateAll(c);
    }

    /** Programme un réveil 5 min avant le prochain match (ou annule s'il n'y en a pas). */
    static void schedule(Context c, long nextStart) {
        Intent i = new Intent(c, EventReceiver.class).setAction(ACTION_WAKE);
        PendingIntent pi = PendingIntent.getBroadcast(c, 1, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        AlarmManager am = c.getSystemService(AlarmManager.class);
        am.cancel(pi);
        if (nextStart == Long.MAX_VALUE) return;
        setAlarm(am, Math.max(nextStart - 5 * 60_000L, System.currentTimeMillis() + 60_000L), pi);
    }

    /** Programme la notification des conseils du soir au prochain 22 h (heure du téléphone). */
    static void scheduleTips(Context c) {
        Intent i = new Intent(c, EventReceiver.class).setAction(ACTION_TIPS);
        PendingIntent pi = PendingIntent.getBroadcast(c, 4, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        ZonedDateTime now = ZonedDateTime.now();
        ZonedDateTime at = now.withHour(TIPS_HOUR).withMinute(0).withSecond(0).withNano(0);
        if (!at.isAfter(now.plusMinutes(1))) at = at.plusDays(1);
        setAlarm(c.getSystemService(AlarmManager.class), at.toInstant().toEpochMilli(), pi);
    }

    private static void setAlarm(AlarmManager am, long at, PendingIntent pi) {
        if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } else {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
    }
}
