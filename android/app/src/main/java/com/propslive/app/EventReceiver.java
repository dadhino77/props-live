package com.propslive.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

/** Réveil avant le coup d'envoi, redémarrage du téléphone, mise à jour de l'appli. */
public class EventReceiver extends BroadcastReceiver {
    static final String ACTION_WAKE = "com.propslive.app.WAKE";

    @Override
    public void onReceive(Context c, Intent intent) {
        if (ACTION_WAKE.equals(intent.getAction())) LiveService.start(c);
        else LiveService.kick(c);
        PropsWidget.updateAll(c);
    }

    /** Programme un réveil 5 min avant le prochain match (ou annule s'il n'y en a pas). */
    static void schedule(Context c, long nextStart) {
        AlarmManager am = c.getSystemService(AlarmManager.class);
        Intent i = new Intent(c, EventReceiver.class).setAction(ACTION_WAKE);
        PendingIntent pi = PendingIntent.getBroadcast(c, 1, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        am.cancel(pi);
        if (nextStart == Long.MAX_VALUE) return;
        long at = Math.max(nextStart - 5 * 60_000L, System.currentTimeMillis() + 60_000L);
        if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) {
            am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        } else {
            am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi);
        }
    }
}
