package com.propslive.app;

import android.content.Context;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Mises à jour de l'interface sans réinstaller l'APK : l'appli compare web/version.json
 * publié sur GitHub Pages avec la version installée, télécharge les fichiers dans un dossier
 * temporaire, vérifie qu'ils sont complets puis remplace l'ancienne version d'un coup.
 * Hors ligne ou en cas de problème, on garde la version précédente (ou celle de l'APK).
 */
final class WebUpdater {
    static final String REMOTE = "https://dadhino77.github.io/props-live/";
    static final String[] FILES = {"index.html", "app.js", "tips.js", "style.css", "manifest.webmanifest"};
    private static final long MIN_INTERVAL = 20 * 60_000L;
    private static volatile long lastCheck = 0;
    private static volatile boolean running = false;

    private WebUpdater() {}

    private static File dir(Context c) {
        return new File(c.getFilesDir(), "web");
    }

    /** Après l'installation d'un nouvel APK, on repart de l'interface qu'il contient. */
    static void resetIfApkChanged(Context c) {
        try {
            android.content.pm.PackageInfo pi = c.getPackageManager().getPackageInfo(c.getPackageName(), 0);
            @SuppressWarnings("deprecation")
            long code = android.os.Build.VERSION.SDK_INT >= 28 ? pi.getLongVersionCode() : pi.versionCode;
            if (Engine.prefs(c).getLong("webApkCode", -1) != code) {
                deleteDir(dir(c));
                Engine.prefs(c).edit().remove("webVersion").putLong("webApkCode", code).apply();
            }
        } catch (Exception ignored) { }
    }

    /** Fichier téléchargé pour ce chemin, ou null s'il faut utiliser celui de l'APK. */
    static InputStream open(Context c, String path) throws IOException {
        for (String f : FILES) {
            if (f.equals(path)) {
                File file = new File(dir(c), f);
                return file.isFile() ? new FileInputStream(file) : null;
            }
        }
        return null;
    }

    /** Vérifie (au plus toutes les 20 min) et appelle onUpdated si une nouvelle version a été installée. */
    static void check(Context ctx, Runnable onUpdated) {
        long now = System.currentTimeMillis();
        if (running || now - lastCheck < MIN_INTERVAL) return;
        lastCheck = now;
        running = true;
        Context c = ctx.getApplicationContext();
        new Thread(() -> {
            boolean ok = false;
            try {
                String version = Engine.getJSON(REMOTE + "version.json?t=" + now).optString("version", "");
                String current = Engine.prefs(c).getString("webVersion", "");
                if (version.isEmpty()) return;
                if (version.equals(current)) { ok = true; return; }

                File tmp = new File(c.getFilesDir(), "web.tmp");
                deleteDir(tmp);
                if (!tmp.mkdirs()) return;
                for (String f : FILES) {
                    byte[] data = download(REMOTE + f + "?v=" + version);
                    if (data == null || data.length < 20) return; // incomplet : on abandonne
                    try (FileOutputStream out = new FileOutputStream(new File(tmp, f))) { out.write(data); }
                }
                String index = new String(readAll(new File(tmp, "index.html")), StandardCharsets.UTF_8);
                if (!index.contains("app.js")) return;

                File target = dir(c);
                deleteDir(target);
                if (!tmp.renameTo(target)) return;
                Engine.prefs(c).edit().putString("webVersion", version).apply();
                ok = true;
                if (onUpdated != null) onUpdated.run();
            } catch (Exception e) {
                android.util.Log.w("PropsLive", "Mise à jour de l'interface impossible : " + e);
            } finally {
                // Échec (hors ligne, réseau lent…) : nouvel essai dans 2 min au lieu de 20
                if (!ok) lastCheck = now - MIN_INTERVAL + 2 * 60_000L;
                running = false;
            }
        }).start();
    }

    private static byte[] download(String url) throws IOException {
        HttpURLConnection con = (HttpURLConnection) new URL(url).openConnection();
        con.setConnectTimeout(10_000);
        con.setReadTimeout(15_000);
        con.setUseCaches(false);
        try {
            if (con.getResponseCode() != 200) return null;
            try (InputStream in = con.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] buf = new byte[16384];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                return out.toByteArray();
            }
        } finally {
            con.disconnect();
        }
    }

    private static byte[] readAll(File f) throws IOException {
        try (InputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
            return out.toByteArray();
        }
    }

    private static void deleteDir(File d) {
        File[] list = d.listFiles();
        if (list != null) for (File f : list) {
            if (f.isDirectory()) deleteDir(f);
            else //noinspection ResultOfMethodCallIgnored
                f.delete();
        }
        //noinspection ResultOfMethodCallIgnored
        d.delete();
    }
}
