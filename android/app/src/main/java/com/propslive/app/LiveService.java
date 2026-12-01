package com.propslive.app;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;

/**
 * Suivi en direct pendant les matchs : interroge ESPN toutes les 15-30 s, met à jour le widget,
 * la notification « Match en cours » et envoie les alertes, même écran éteint.
 * S'arrête tout seul quand plus aucun match n'est en cours, et programme un réveil
 * quelques minutes avant le prochain coup d'envoi.
 */
public class LiveService extends Service {
    private HandlerThread thread;
    private Handler handler;
    private PowerManager.WakeLock wakeLock;
    private boolean forceNext = true;

    /** Décide quoi faire selon l'état des matchs (sans réseau) : lancer le suivi ou programmer un réveil. */
    static void kick(Context c) {
        Engine.Status s = Engine.status(c);
        if (s.live || s.soon) start(c);
        else EventReceiver.schedule(c, s.nextStart);
    }

    static void start(Context c) {
        try {
            c.startForegroundService(new Intent(c, LiveService.class));
        } catch (RuntimeException e) {
            // Android peut refuser un service lancé en arrière-plan : simple mise à jour ponctuelle.
            new Thread(() -> {
                Engine.Status s = Engine.refresh(c, true);
                PropsWidget.updateAll(c);
                EventReceiver.schedule(c, s.nextStart);
            }).start();
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        Engine.ensureChannels(this);
        Notification n = Engine.liveNotification(this);
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(Engine.NOTIF_LIVE, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            else startForeground(Engine.NOTIF_LIVE, n);
        } catch (RuntimeException e) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (handler == null) {
            thread = new HandlerThread("props-live");
            thread.start();
            handler = new Handler(thread.getLooper());
        }
        handler.removeCallbacks(tick);
        forceNext = true;
        handler.post(tick);
        return START_STICKY;
    }

    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            Context c = LiveService.this;
            Engine.Status s = Engine.refresh(c, forceNext);
            forceNext = false;
            PropsWidget.updateAll(c);
            if (s.live || s.soon) {
                c.getSystemService(NotificationManager.class).notify(Engine.NOTIF_LIVE, Engine.liveNotification(c));
                int interval = Math.max(15, Engine.settings(c).optInt("interval", 15));
                long delay = s.live ? interval * 1000L : 30_000L;
                holdWakeLock(delay + 60_000L);
                handler.postDelayed(this, delay);
            } else {
                EventReceiver.schedule(c, s.nextStart);
                stopForeground(STOP_FOREGROUND_REMOVE);
                stopSelf();
            }
        }
    };

    /** Garde le processeur éveillé entre deux mises à jour (écran éteint). */
    private void holdWakeLock(long ms) {
        if (wakeLock == null) {
            PowerManager pm = getSystemService(PowerManager.class);
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PropsLive:live");
            wakeLock.setReferenceCounted(false);
        }
        wakeLock.acquire(ms);
    }

    @Override
    public void onDestroy() {
        if (handler != null) handler.removeCallbacksAndMessages(null);
        if (thread != null) thread.quitSafely();
        if (wakeLock != null && wakeLock.isHeld()) wakeLock.release();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
