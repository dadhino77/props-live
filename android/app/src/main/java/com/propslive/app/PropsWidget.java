package com.propslive.app;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.widget.RemoteViews;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/** Widget d'écran d'accueil : la liste de mes paris avec la valeur en direct. */
public class PropsWidget extends AppWidgetProvider {
    static final String ACTION_REFRESH = "com.propslive.app.REFRESH";

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) {
        render(c, m, ids);
        // Mise à jour périodique (toutes les 30 min) : rafraîchissement ponctuel en arrière-plan.
        PendingResult pr = goAsync();
        new Thread(() -> {
            try {
                Engine.Status s = Engine.refresh(c, false);
                render(c, m, ids);
                if (!(s.live || s.soon)) EventReceiver.schedule(c, s.nextStart);
            } finally {
                pr.finish();
            }
        }).start();
    }

    @Override
    public void onReceive(Context c, Intent intent) {
        super.onReceive(c, intent);
        if (!ACTION_REFRESH.equals(intent.getAction())) return;
        Engine.Status s = Engine.status(c);
        if (s.live || s.soon) {
            LiveService.start(c); // toucher le widget autorise le lancement du suivi
            return;
        }
        PendingResult pr = goAsync();
        new Thread(() -> {
            try {
                Engine.Status st = Engine.refresh(c, true);
                updateAll(c);
                if (st.live || st.soon) LiveService.start(c);
                else EventReceiver.schedule(c, st.nextStart);
            } finally {
                pr.finish();
            }
        }).start();
    }

    static void updateAll(Context c) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        int[] ids = m.getAppWidgetIds(new ComponentName(c, PropsWidget.class));
        if (ids.length > 0) render(c, m, ids);
    }

    static void render(Context c, AppWidgetManager m, int[] ids) {
        Engine.Status s = Engine.status(c);
        long at = Engine.updatedAt(c);
        String status;
        int color;
        if (s.live) {
            status = "● EN DIRECT";
            color = Engine.C_LIVE;
        } else {
            status = at > 0 ? "MAJ " + new SimpleDateFormat("HH:mm", Locale.FRANCE).format(new Date(at)) : "";
            color = Engine.C_DIM;
        }

        PendingIntent open = Engine.openApp(c);
        Intent refresh = new Intent(c, PropsWidget.class).setAction(ACTION_REFRESH);
        PendingIntent refreshPi = PendingIntent.getBroadcast(c, 2, refresh, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        // Le modèle de clic des lignes doit être modifiable (Android complète l'intent).
        int tplFlags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        PendingIntent rowTpl = PendingIntent.getActivity(c, 3,
                new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP), tplFlags);

        for (int id : ids) {
            RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget);
            Intent svc = new Intent(c, WidgetService.class).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id);
            svc.setData(Uri.parse(svc.toUri(Intent.URI_INTENT_SCHEME)));
            v.setRemoteAdapter(R.id.list, svc);
            v.setEmptyView(R.id.list, R.id.empty);
            v.setPendingIntentTemplate(R.id.list, rowTpl);
            v.setOnClickPendingIntent(R.id.header, open);
            v.setOnClickPendingIntent(R.id.empty, open);
            v.setOnClickPendingIntent(R.id.refresh, refreshPi);
            v.setTextViewText(R.id.status, status);
            v.setTextColor(R.id.status, color);
            m.updateAppWidget(id, v);
        }
        m.notifyAppWidgetViewDataChanged(ids, R.id.list);
    }
}
