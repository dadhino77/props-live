package com.propslive.app;

import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;
import android.widget.RemoteViewsService;

import java.util.ArrayList;
import java.util.List;

/** Fournit les lignes de la liste du widget. */
public class WidgetService extends RemoteViewsService {
    @Override
    public RemoteViewsFactory onGetViewFactory(Intent intent) {
        return new Factory(getApplicationContext());
    }

    static final class Factory implements RemoteViewsFactory {
        private final Context c;
        private List<Engine.Row> rows = new ArrayList<>();

        Factory(Context c) { this.c = c; }

        @Override public void onCreate() { }
        @Override public void onDataSetChanged() { rows = Engine.rows(c); }
        @Override public void onDestroy() { rows.clear(); }
        @Override public int getCount() { return rows.size(); }
        @Override public RemoteViews getLoadingView() { return null; }
        @Override public int getViewTypeCount() { return 1; }
        @Override public long getItemId(int position) { return position; }
        @Override public boolean hasStableIds() { return false; }

        @Override
        public RemoteViews getViewAt(int position) {
            RemoteViews v = new RemoteViews(c.getPackageName(), R.layout.widget_row);
            if (position >= rows.size()) return v;
            Engine.Row r = rows.get(position);
            v.setTextViewText(R.id.name, r.name);
            v.setTextViewText(R.id.sub, r.game.isEmpty() ? r.line : r.line + " · " + r.game);
            v.setTextViewText(R.id.value, r.value);
            v.setTextColor(R.id.value, r.color);
            v.setTextViewText(R.id.of, r.of);
            v.setTextViewText(R.id.note, r.note);
            v.setTextColor(R.id.note, "live".equals(r.status) ? Engine.C_MUTED : r.color);
            v.setInt(R.id.bar, "setBackgroundColor", r.color);
            int pb = "won".equals(r.status) ? R.id.pb_won : "lost".equals(r.status) ? R.id.pb_lost : R.id.pb_live;
            for (int id : new int[]{R.id.pb_live, R.id.pb_won, R.id.pb_lost}) v.setViewVisibility(id, id == pb ? View.VISIBLE : View.GONE);
            v.setProgressBar(pb, 100, r.progress, false);
            v.setOnClickFillInIntent(R.id.row, new Intent());
            return v;
        }
    }
}
