package com.propslive.app;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Logique partagée par le widget, le service de suivi et l'appli :
 * stockage, données ESPN, calcul des paris (mêmes règles que web/app.js) et alertes.
 * Le cache a exactement le même format JSON que celui de l'appli web.
 */
final class Engine {
    static final String API = "https://site.api.espn.com/apis/site/v2/sports/basketball/nba";
    static final String CH_LIVE = "live";
    static final String CH_ALERTS = "alerts";
    static final String CH_TIPS = "tips";
    static final int NOTIF_LIVE = 1;
    static final int NOTIF_TIPS = 3;
    static final String TIPS_URL = "https://dadhino77.github.io/props-live/data/tips.json";

    static final int C_ACCENT = 0xFFFF7A1A, C_WON = 0xFF2FD47A, C_LOST = 0xFFFF5C63,
            C_LIVE = 0xFFFF3D4A, C_MUTED = 0xFF8B95A4, C_DIM = 0xFF5E6775;

    private static final long MIN = 60_000L;

    private Engine() {}

    /* ------------------------------------------------------------ stockage */

    static SharedPreferences prefs(Context c) {
        return c.getApplicationContext().getSharedPreferences("props", Context.MODE_PRIVATE);
    }

    static synchronized JSONArray bets(Context c) {
        try { return new JSONArray(prefs(c).getString("bets", "[]")); } catch (JSONException e) { return new JSONArray(); }
    }

    static synchronized JSONObject cache(Context c) {
        JSONObject o;
        try { o = new JSONObject(prefs(c).getString("cache", "{}")); } catch (JSONException e) { o = new JSONObject(); }
        try {
            for (String k : new String[]{"games", "players", "injuries"}) if (o.optJSONObject(k) == null) o.put(k, new JSONObject());
        } catch (JSONException ignored) { }
        return o;
    }

    static synchronized JSONObject settings(Context c) {
        try { return new JSONObject(prefs(c).getString("settings", "{}")); } catch (JSONException e) { return new JSONObject(); }
    }

    static synchronized void saveCache(Context c, JSONObject cache) {
        prefs(c).edit().putString("cache", cache.toString()).putLong("okAt", System.currentTimeMillis()).apply();
    }

    /** L'appli web envoie ses paris, son cache et ses réglages à chaque changement. */
    static synchronized void syncFromWeb(Context c, String bets, String cache, String settings) {
        prefs(c).edit()
                .putString("bets", bets)
                .putString("cache", cache)
                .putString("settings", settings)
                .putLong("webAt", System.currentTimeMillis())
                .apply();
    }

    /** Anti-doublon commun appli/service : renvoie true la première fois qu'une alerte est vue. */
    static synchronized boolean claim(Context c, String key) {
        SharedPreferences p = prefs(c);
        try {
            JSONObject seen = new JSONObject(p.getString("seen", "{}"));
            if (seen.has(key)) return false;
            long now = System.currentTimeMillis();
            seen.put(key, now);
            for (Iterator<String> it = seen.keys(); it.hasNext(); ) {
                if (now - seen.optLong(it.next()) > 4 * 24 * 60 * MIN) it.remove();
            }
            p.edit().putString("seen", seen.toString()).apply();
            return true;
        } catch (JSONException e) {
            return true;
        }
    }

    static long updatedAt(Context c) {
        SharedPreferences p = prefs(c);
        return Math.max(p.getLong("okAt", 0), p.getLong("webAt", 0));
    }

    /* ------------------------------------------------------------ réseau */

    static JSONObject getJSON(String url) throws Exception {
        HttpURLConnection con = (HttpURLConnection) new URL(url).openConnection();
        con.setConnectTimeout(10_000);
        con.setReadTimeout(15_000);
        con.setRequestProperty("Accept", "application/json");
        try {
            if (con.getResponseCode() != 200) throw new Exception("HTTP " + con.getResponseCode());
            try (InputStream in = con.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                return new JSONObject(out.toString(StandardCharsets.UTF_8.name()));
            }
        } finally {
            con.disconnect();
        }
    }

    /* ------------------------------------------------------------ rafraîchissement */

    static final class Status {
        boolean live;          // au moins un match en cours
        boolean soon;          // un match commence dans moins de 10 min (ou a passé l'heure)
        long nextStart = Long.MAX_VALUE;
    }

    /** Interroge ESPN pour les matchs qui en ont besoin, met à jour le cache et envoie les alertes. */
    static Status refresh(Context c, boolean force) {
        long now = System.currentTimeMillis();
        JSONArray bets = bets(c);
        // Si l'appli est ouverte, c'est elle qui interroge ESPN : on évite de doubler les requêtes.
        boolean webActive = MainActivity.visible && now - prefs(c).getLong("webAt", 0) < 25_000;
        if (!webActive && bets.length() > 0) {
            JSONObject cache = cache(c);
            JSONObject games = cache.optJSONObject("games");
            boolean any = false;
            for (String id : gameIds(bets)) {
                JSONObject g = games.optJSONObject(id);
                if (g != null && g.optBoolean("done")) continue;
                if (!force && g != null && !due(g, now)) continue;
                try {
                    apply(cache, id, getJSON(API + "/summary?event=" + id), bets, now);
                    any = true;
                } catch (Exception ignored) { /* réseau indisponible : on réessaiera */ }
            }
            if (any) saveCache(c, cache);
        }
        JSONObject cache = cache(c);
        if (!MainActivity.visible) detect(c, bets, cache, now); // appli ouverte : elle affiche elle-même les alertes
        return status(bets, cache, now);
    }

    static Status status(Context c) {
        return status(bets(c), cache(c), System.currentTimeMillis());
    }

    private static Status status(JSONArray bets, JSONObject cache, long now) {
        Status s = new Status();
        JSONObject games = cache.optJSONObject("games");
        for (String id : gameIds(bets)) {
            JSONObject g = games == null ? null : games.optJSONObject(id);
            String date = g != null ? g.optString("date") : dateOfGame(bets, id);
            long start = parseDate(date);
            String state = g == null ? "pre" : g.optString("state");
            if (g != null && g.optBoolean("done")) continue;
            if ("in".equals(state)) s.live = true;
            else if ("post".equals(state)) s.soon = true; // fin de match : encore quelques minutes de suivi
            else if (start - now < 10 * MIN) s.soon = true;
            else s.nextStart = Math.min(s.nextStart, start);
        }
        return s;
    }

    private static boolean due(JSONObject g, long now) {
        String state = g.optString("state");
        long last = g.optLong("fetchedAt", 0);
        if ("in".equals(state)) return true;
        if ("post".equals(state)) return now - last > MIN;
        long start = parseDate(g.optString("date"));
        return start - now < 10 * MIN || now - last > 30 * MIN;
    }

    private static Set<String> gameIds(JSONArray bets) {
        Set<String> ids = new LinkedHashSet<>();
        for (int i = 0; i < bets.length(); i++) {
            JSONObject b = bets.optJSONObject(i);
            if (b != null) ids.add(b.optString("gameId"));
        }
        return ids;
    }

    private static String dateOfGame(JSONArray bets, String id) {
        for (int i = 0; i < bets.length(); i++) {
            JSONObject b = bets.optJSONObject(i);
            if (b != null && id.equals(b.optString("gameId"))) return b.optString("date");
        }
        return "";
    }

    /* ------------------------------------------------------------ lecture ESPN */

    private static void apply(JSONObject cache, String id, JSONObject d, JSONArray bets, long now) throws JSONException {
        JSONObject header = d.getJSONObject("header");
        JSONObject comp = header.getJSONArray("competitions").getJSONObject(0);
        JSONObject game = parseGame(header.optString("id", id), comp);
        JSONObject games = cache.getJSONObject("games");
        JSONObject prev = games.optJSONObject(id);
        game.put("fetchedAt", now);
        if ("post".equals(game.optString("state"))) {
            long since = prev != null && prev.has("postSince") ? prev.optLong("postSince") : now;
            game.put("postSince", since);
            boolean old = now - parseDate(game.optString("date")) > 5 * 60 * MIN;
            if (old || now - since > 15 * MIN) game.put("done", true);
        }
        games.put(id, game);

        Set<String> wanted = new HashSet<>();
        for (int i = 0; i < bets.length(); i++) {
            JSONObject b = bets.optJSONObject(i);
            if (b != null && id.equals(b.optString("gameId"))) wanted.add(b.optString("athleteId"));
        }

        JSONObject players = cache.getJSONObject("players");
        JSONObject keep = players.optJSONObject(id);
        if (keep == null) keep = new JSONObject();
        JSONObject box = d.optJSONObject("boxscore");
        JSONArray teams = box == null ? null : box.optJSONArray("players");
        if (teams != null) {
            for (int t = 0; t < teams.length(); t++) {
                JSONArray statsArr = teams.getJSONObject(t).optJSONArray("statistics");
                JSONObject st = statsArr == null || statsArr.length() == 0 ? null : statsArr.optJSONObject(0);
                if (st == null) continue;
                JSONArray names = st.optJSONArray("names");
                if (names == null) names = st.optJSONArray("labels");
                JSONArray athletes = st.optJSONArray("athletes");
                if (names == null || athletes == null) continue;
                for (int a = 0; a < athletes.length(); a++) {
                    JSONObject at = athletes.getJSONObject(a);
                    String aid = at.getJSONObject("athlete").optString("id");
                    if (!wanted.contains(aid)) continue;
                    JSONArray vals = at.optJSONArray("stats");
                    JSONObject p = new JSONObject();
                    p.put("on", at.optBoolean("active"));
                    p.put("dnp", at.optBoolean("didNotPlay"));
                    p.put("ej", at.optBoolean("ejected"));
                    p.put("s", vals != null && vals.length() > 0 ? parseRow(names, vals) : JSONObject.NULL);
                    keep.put(aid, p);
                }
            }
        }
        players.put(id, keep);

        JSONObject inj = new JSONObject();
        JSONArray injTeams = d.optJSONArray("injuries");
        if (injTeams != null) {
            for (int t = 0; t < injTeams.length(); t++) {
                JSONArray list = injTeams.getJSONObject(t).optJSONArray("injuries");
                if (list == null) continue;
                for (int i = 0; i < list.length(); i++) {
                    JSONObject x = list.getJSONObject(i);
                    JSONObject ath = x.optJSONObject("athlete");
                    if (ath != null && wanted.contains(ath.optString("id"))) inj.put(ath.optString("id"), x.optString("status"));
                }
            }
        }
        cache.getJSONObject("injuries").put(id, inj);
    }

    private static JSONObject parseGame(String id, JSONObject comp) throws JSONException {
        JSONObject st = comp.getJSONObject("status");
        JSONObject type = st.getJSONObject("type");
        JSONArray comps = comp.getJSONArray("competitors");
        List<JSONObject> teams = new ArrayList<>();
        for (int i = 0; i < comps.length(); i++) {
            JSONObject c = comps.getJSONObject(i);
            JSONObject team = c.getJSONObject("team");
            JSONObject t = new JSONObject();
            t.put("id", team.optString("id"));
            t.put("abbr", team.optString("abbreviation"));
            t.put("name", team.optString("displayName"));
            String logo = team.optString("logo", "");
            JSONArray logos = team.optJSONArray("logos");
            if (logo.isEmpty() && logos != null && logos.length() > 0) logo = logos.getJSONObject(0).optString("href");
            t.put("logo", logo);
            String score = c.optString("score", "");
            t.put("score", score.isEmpty() ? JSONObject.NULL : (Object) num(score));
            t.put("home", "home".equals(c.optString("homeAway")));
            teams.add(t);
        }
        Collections.sort(teams, (a, b) -> Boolean.compare(a.optBoolean("home"), b.optBoolean("home")));
        JSONObject g = new JSONObject();
        g.put("id", id);
        g.put("date", comp.optString("date"));
        g.put("state", type.optString("state"));
        g.put("sname", type.optString("name"));
        g.put("period", st.optInt("period"));
        g.put("clock", st.optString("displayClock", ""));
        g.put("teams", new JSONArray(teams));
        return g;
    }

    private static JSONObject parseRow(JSONArray names, JSONArray v) throws JSONException {
        JSONObject s = new JSONObject();
        for (String k : new String[]{"MIN", "PTS", "REB", "AST", "STL", "BLK", "TO", "PF"}) s.put(k, num(at(names, v, k)));
        int[] fg = pair(at(names, v, "FG")), tp = pair(at(names, v, "3PT")), ft = pair(at(names, v, "FT"));
        s.put("fgm", fg[0]).put("fga", fg[1]).put("tpm", tp[0]).put("tpa", tp[1]).put("ftm", ft[0]).put("fta", ft[1]);
        return s;
    }

    private static String at(JSONArray names, JSONArray v, String k) {
        for (int i = 0; i < names.length(); i++) if (k.equals(names.optString(i))) return v.optString(i, "");
        return "";
    }

    private static int num(String s) {
        try { return Integer.parseInt(s.trim()); } catch (Exception e) { return 0; }
    }

    private static int[] pair(String s) {
        String[] p = s.split("-");
        return new int[]{p.length > 0 ? num(p[0]) : 0, p.length > 1 ? num(p[1]) : 0};
    }

    /* ------------------------------------------------------------ calcul d'un pari */

    static final class Eval {
        int value, target, maxUnder;
        String status; // pre | live | won | lost | push | void
        JSONObject g, p;
    }

    static int statValue(JSONObject s, String stat) {
        int pts = s.optInt("PTS"), reb = s.optInt("REB"), ast = s.optInt("AST");
        switch (stat) {
            case "REB": return reb;
            case "AST": return ast;
            case "3PM": return s.optInt("tpm");
            case "PRA": return pts + reb + ast;
            case "PR": return pts + reb;
            case "PA": return pts + ast;
            case "RA": return reb + ast;
            case "STL": return s.optInt("STL");
            case "BLK": return s.optInt("BLK");
            default: return pts;
        }
    }

    static String unit(String stat) {
        switch (stat) {
            case "REB": return "reb";
            case "AST": return "pd";
            case "3PM": return "à 3 pts";
            case "PRA": return "pts+reb+pd";
            case "PR": return "pts+reb";
            case "PA": return "pts+pd";
            case "RA": return "reb+pd";
            case "STL": return "int";
            case "BLK": return "ctr";
            default: return "pts";
        }
    }

    private static boolean isVoidGame(JSONObject g) {
        String n = g.optString("sname");
        return n.equals("STATUS_POSTPONED") || n.equals("STATUS_CANCELED") || n.equals("STATUS_SUSPENDED") || n.equals("STATUS_FORFEIT");
    }

    static Eval eval(JSONObject b, JSONObject cache) {
        Eval e = new Eval();
        String gid = b.optString("gameId"), aid = b.optString("athleteId");
        JSONObject games = cache.optJSONObject("games"), players = cache.optJSONObject("players");
        e.g = games == null ? null : games.optJSONObject(gid);
        JSONObject pl = players == null ? null : players.optJSONObject(gid);
        e.p = pl == null ? null : pl.optJSONObject(aid);
        JSONObject s = e.p == null ? null : e.p.optJSONObject("s");
        e.value = s == null ? 0 : statValue(s, b.optString("stat"));
        double line = b.optDouble("line", 0);
        boolean over = "over".equals(b.optString("side"));
        e.target = (int) Math.floor(line) + 1;
        e.maxUnder = (int) Math.ceil(line) - 1;
        if (e.g == null) { e.status = "pre"; return e; }
        if (isVoidGame(e.g)) { e.status = "void"; return e; }
        boolean fin = "post".equals(e.g.optString("state"));
        if (fin && (e.p == null || e.p.optBoolean("dnp") || s == null)) e.status = "void";
        else if (over) e.status = e.value > line ? "won" : fin ? (e.value == line ? "push" : "lost") : null;
        else e.status = e.value > line ? "lost" : fin ? (e.value == line ? "push" : "won") : null;
        if (e.status == null) e.status = "in".equals(e.g.optString("state")) ? "live" : "pre";
        return e;
    }

    static boolean isDone(String st) {
        return st.equals("won") || st.equals("lost") || st.equals("push") || st.equals("void");
    }

    /* ------------------------------------------------------------ affichage */

    static String fmt(double v) {
        String s = v == Math.floor(v) ? String.valueOf((long) v) : String.valueOf(v);
        return s.replace('.', ',');
    }

    static String shortName(String name) {
        int i = name.indexOf(' ');
        return i > 0 && i < name.length() - 1 ? name.charAt(0) + ". " + name.substring(i + 1) : name;
    }

    static long parseDate(String iso) {
        if (iso == null || iso.isEmpty()) return 0;
        try { return OffsetDateTime.parse(iso).toInstant().toEpochMilli(); } catch (Exception e) { return 0; }
    }

    static String gameStatus(JSONObject g) {
        if (g == null) return "";
        if (isVoidGame(g)) return "STATUS_POSTPONED".equals(g.optString("sname")) ? "Reporté" : "Annulé";
        String state = g.optString("state");
        if ("pre".equals(state)) {
            long t = parseDate(g.optString("date"));
            ZonedDateTime z = java.time.Instant.ofEpochMilli(t).atZone(ZoneId.systemDefault());
            String hm = z.format(DateTimeFormatter.ofPattern("HH:mm", Locale.FRANCE));
            LocalDate today = LocalDate.now();
            if (z.toLocalDate().equals(today)) return hm;
            if (z.toLocalDate().equals(today.plusDays(1))) return "demain " + hm;
            return z.format(DateTimeFormatter.ofPattern("EEE d", Locale.FRANCE)) + " " + hm;
        }
        if ("post".equals(state)) return g.optInt("period") > 4 ? "Terminé (prol.)" : "Terminé";
        int p = g.optInt("period");
        String per = p <= 4 ? "Q" + p : p == 5 ? "Prol." : "Prol. " + (p - 4);
        String sn = g.optString("sname");
        if ("STATUS_HALFTIME".equals(sn)) return "Mi-temps";
        if ("STATUS_END_PERIOD".equals(sn)) return "Fin " + per;
        return per + " " + g.optString("clock");
    }

    /** Une ligne du widget / de la notification. */
    static final class Row {
        String name, line, value, of, note, game;
        int color, progress, rank;
        String status;
    }

    static List<Row> rows(Context c) {
        JSONArray bets = bets(c);
        JSONObject cache = cache(c);
        List<Row> rows = new ArrayList<>();
        for (int i = 0; i < bets.length(); i++) {
            JSONObject b = bets.optJSONObject(i);
            if (b == null) continue;
            Eval e = eval(b, cache);
            String stat = b.optString("stat");
            double line = b.optDouble("line", 0);
            boolean over = "over".equals(b.optString("side"));
            Row r = new Row();
            r.status = e.status;
            r.name = b.optString("name");
            r.line = (over ? "Plus de " : "Moins de ") + fmt(line) + " " + unit(stat);
            r.value = String.valueOf(e.value);
            r.of = "/" + fmt(line);
            r.game = gameStatus(e.g);
            int goal = over ? e.target : e.maxUnder + 1;
            r.progress = Math.max(0, Math.min(100, Math.round(100f * e.value / Math.max(goal, 1))));
            switch (e.status) {
                case "won": r.color = C_WON; r.note = "Validé ✓"; break;
                case "lost": r.color = C_LOST; r.note = "Perdu"; break;
                case "push": r.color = C_MUTED; r.note = "Remboursé"; break;
                case "void": r.color = C_MUTED; r.note = "Annulé"; break;
                case "live":
                    r.color = C_ACCENT;
                    r.note = over ? "encore " + (e.target - e.value) : (e.maxUnder - e.value == 0 ? "à la limite" : "marge " + (e.maxUnder - e.value));
                    break;
                default: r.color = C_DIM; r.note = "à venir"; break;
            }
            String gs = e.g == null ? "pre" : e.g.optString("state");
            int gameRank = "in".equals(gs) ? 0 : "pre".equals(gs) ? 1 : 2;
            int betRank = e.status.equals("live") || e.status.equals("pre") ? 0 : e.status.equals("won") ? 1 : e.status.equals("lost") ? 3 : 2;
            r.rank = gameRank * 10 + betRank;
            rows.add(r);
        }
        Collections.sort(rows, (a, b) -> a.rank != b.rank ? Integer.compare(a.rank, b.rank) : a.name.compareTo(b.name));
        return rows;
    }

    /* ------------------------------------------------------------ notifications */

    static void ensureChannels(Context c) {
        NotificationManager nm = c.getSystemService(NotificationManager.class);
        NotificationChannel live = new NotificationChannel(CH_LIVE, "Match en cours", NotificationManager.IMPORTANCE_LOW);
        live.setDescription("Résumé de tes paris pendant les matchs");
        live.setShowBadge(false);
        NotificationChannel alerts = new NotificationChannel(CH_ALERTS, "Alertes paris", NotificationManager.IMPORTANCE_HIGH);
        alerts.setDescription("Pari validé ou perdu, 5 fautes, exclusion");
        alerts.enableVibration(true);
        alerts.setVibrationPattern(new long[]{0, 120, 80, 120});
        nm.createNotificationChannel(live);
        nm.createNotificationChannel(alerts);
        NotificationChannel tips = new NotificationChannel(CH_TIPS, "Conseils du soir", NotificationManager.IMPORTANCE_DEFAULT);
        tips.setDescription("Les meilleurs paliers de la soirée, à 22 h");
        nm.createNotificationChannel(tips);
    }

    static boolean canNotify(Context c) {
        return Build.VERSION.SDK_INT < 33
                || c.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
    }

    /** Conseils du soir publiés par le serveur → notification (appelé par l'alarme de 22 h). */
    static void tipsNotify(Context c) {
        if (!canNotify(c) || !settings(c).optBoolean("tipsNotif", true)) return;
        long now = System.currentTimeMillis();
        JSONObject d;
        try { d = getJSON(TIPS_URL + "?t=" + now); } catch (Exception e) { return; }
        JSONArray picks = d.optJSONArray("picks");
        if (picks == null || picks.length() == 0 || now - d.optLong("at") > 14 * 3600_000L) return;
        boolean upcoming = false;
        for (int i = 0; i < picks.length(); i++) {
            JSONObject p = picks.optJSONObject(i);
            JSONObject g = p == null ? null : p.optJSONObject("game");
            if (g != null && parseDate(g.optString("date")) > now) { upcoming = true; break; }
        }
        if (!upcoming) return; // conseils d'un soir déjà joué
        ensureChannels(c);
        StringBuilder big = new StringBuilder();
        String first = "";
        for (int i = 0; i < Math.min(5, picks.length()); i++) {
            JSONObject p = picks.optJSONObject(i);
            if (p == null) continue;
            double prob = p.optDouble("p", 0);
            String line = shortName(p.optString("name")) + " · " + p.optInt("k") + "+ " + tipUnit(p.optString("stat"))
                    + " · " + Math.round(prob * 100) + " % · mini " + String.format(Locale.FRANCE, "%.2f", prob > 0 ? 1 / prob : 0);
            if (big.length() > 0) big.append('\n');
            big.append(line);
            if (first.isEmpty()) first = line;
        }
        Intent open = new Intent(c, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("tab", "tips");
        PendingIntent pi = PendingIntent.getActivity(c, 5, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(c, CH_TIPS)
                .setSmallIcon(R.drawable.ic_stat_ball)
                .setContentTitle("🎯 Conseils du soir · " + picks.length() + " paliers")
                .setContentText(first)
                .setStyle(new Notification.BigTextStyle().bigText(big))
                .setColor(C_ACCENT)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_RECOMMENDATION)
                .setContentIntent(pi)
                .build();
        c.getSystemService(NotificationManager.class).notify(NOTIF_TIPS, n);
    }

    // « 1 point », « 2 rebonds »…
    private static String nearText(int left, String stat) {
        String one, many;
        switch (stat) {
            case "PTS": one = "point"; many = "points"; break;
            case "REB": one = "rebond"; many = "rebonds"; break;
            case "AST": one = "passe"; many = "passes"; break;
            case "3PM": one = "panier à 3"; many = "paniers à 3"; break;
            case "STL": one = "interception"; many = "interceptions"; break;
            case "BLK": one = "contre"; many = "contres"; break;
            default: return left + " (" + unit(stat) + ")";
        }
        return left + " " + (left > 1 ? many : one);
    }

    private static String tipUnit(String stat) {
        switch (stat) {
            case "REB": return "reb";
            case "AST": return "pd";
            case "PRA": return "P+R+P";
            case "3PM": return "à 3 pts";
            default: return "pts";
        }
    }

    static PendingIntent openApp(Context c) {
        Intent i = new Intent(c, MainActivity.class).setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        return PendingIntent.getActivity(c, 0, i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private static void alert(Context c, String title, String body, int color) {
        if (!canNotify(c)) return;
        Notification n = new Notification.Builder(c, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_ball)
                .setContentTitle(title)
                .setContentText(body)
                .setColor(color)
                .setAutoCancel(true)
                .setCategory(Notification.CATEGORY_EVENT)
                .setContentIntent(openApp(c))
                .build();
        c.getSystemService(NotificationManager.class).notify((title + body).hashCode(), n);
    }

    private static void detect(Context c, JSONArray bets, JSONObject cache, long now) {
        boolean on = settings(c).optBoolean("notif", true);
        Set<String> alerted = new HashSet<>();
        for (int i = 0; i < bets.length(); i++) {
            JSONObject b = bets.optJSONObject(i);
            if (b == null) continue;
            Eval e = eval(b, cache);
            if (e.g == null) continue;
            String state = e.g.optString("state");
            boolean fresh = "in".equals(state)
                    || ("post".equals(state) && !e.g.optBoolean("done") && now - e.g.optLong("postSince", now) < 10 * MIN);
            String stat = b.optString("stat");
            String name = b.optString("name");
            String gid = b.optString("gameId"), aid = b.optString("athleteId");
            String line = ("over".equals(b.optString("side")) ? "Plus" : "Moins") + " de " + fmt(b.optDouble("line")) + " " + unit(stat);

            if (isDone(e.status) && fresh) {
                String key = gid + ":" + b.optString("id") + ":" + stat + b.optString("side") + fmt(b.optDouble("line")) + ":" + e.status;
                if (claim(c, key) && on) {
                    String t;
                    int col;
                    switch (e.status) {
                        case "won": t = "✅ Pari validé · "; col = C_WON; break;
                        case "lost": t = "❌ Pari perdu · "; col = C_LOST; break;
                        case "push": t = "↩︎ Remboursé · "; col = C_MUTED; break;
                        default: t = "⚪ Pari annulé · "; col = C_MUTED; break;
                    }
                    alert(c, t + name, e.value + " " + unit(stat) + " — " + line, col);
                }
            }
            // « Presque » : plus que 1 ou 2 pour valider un « plus de » (même clé que l'appli web)
            int left = e.target - e.value;
            if ("in".equals(state) && "live".equals(e.status) && "over".equals(b.optString("side")) && left >= 1 && left <= 2
                    && claim(c, gid + ":" + b.optString("id") + ":" + stat + fmt(b.optDouble("line")) + ":near") && on) {
                alert(c, "🔥 " + name + " : plus que " + nearText(left, stat) + " !",
                        e.value + " / " + fmt(b.optDouble("line")) + " " + unit(stat) + " · " + gameStatus(e.g), C_ACCENT);
            }
            JSONObject s = e.p == null ? null : e.p.optJSONObject("s");
            int pf = s == null ? 0 : s.optInt("PF");
            int pts = s == null ? 0 : s.optInt("PTS");
            if ("in".equals(state) && !alerted.contains(aid)) {
                if ((pf >= 6 || (e.p != null && e.p.optBoolean("ej"))) && claim(c, gid + ":" + aid + ":f6")) {
                    claim(c, gid + ":" + aid + ":f5");
                    alerted.add(aid);
                    if (on) alert(c, "🟥 " + name + " exclu", pf + " fautes · " + pts + " pts", C_LOST);
                } else if (pf == 5 && claim(c, gid + ":" + aid + ":f5")) {
                    alerted.add(aid);
                    if (on) alert(c, "⚠️ " + name + " : 5 fautes", "Risque d'exclusion · " + pts + " pts", 0xFFFFB020);
                }
            }
        }
    }

    /** Notification permanente pendant les matchs : résumé de chaque pari. */
    static Notification liveNotification(Context c) {
        List<Row> rows = rows(c);
        int live = 0;
        for (Row r : rows) if ("live".equals(r.status)) live++;
        String title;
        if (live > 0) title = "En direct · " + live + " pari" + (live > 1 ? "s" : "") + " en cours";
        else if (!rows.isEmpty() && "pre".equals(rows.get(0).status)) title = "Match à venir · " + rows.get(0).game;
        else title = "Props Live · suivi des matchs";
        StringBuilder big = new StringBuilder();
        String first = "";
        int n = 0;
        for (Row r : rows) {
            if (n >= 8) break;
            String l = shortName(r.name) + "  " + r.value + r.of + "  · " + ("live".equals(r.status) || "pre".equals(r.status) ? r.game : r.note);
            if (n == 0) first = l;
            if (n > 0) big.append('\n');
            big.append(l);
            n++;
        }
        Notification.Builder b = new Notification.Builder(c, CH_LIVE)
                .setSmallIcon(R.drawable.ic_stat_ball)
                .setContentTitle(title)
                .setContentText(first)
                .setStyle(new Notification.BigTextStyle().bigText(big))
                .setColor(C_ACCENT)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setCategory(Notification.CATEGORY_STATUS)
                .setContentIntent(openApp(c));
        if (Build.VERSION.SDK_INT >= 31) b.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE);
        return b.build();
    }
}
