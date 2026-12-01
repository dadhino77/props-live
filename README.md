# Props Live

Suivi en direct de mes paris joueurs NBA (points, rebonds, passes, combinés…), avec un **widget Android** pour l'écran d'accueil.

- Valeur actuelle de chaque joueur, ligne pariée, progression, statut du match
- Pari **validé / perdu / remboursé / annulé** calculé automatiquement
- Alertes : pari validé ou perdu, 5 fautes, exclusion — même écran éteint pendant les matchs
- **Conseils du soir** : 10 paliers sélectionnés (projection de chaque joueur, défense adverse et **défense par poste** recalculée chaque nuit, total et écart du match, blessures, forme récente, mouvement de cote) avec la probabilité, la cote mini à exiger et la cote DraftKings de référence, plus des repères sur les paliers de points des stars
- **Bilan des conseils** : chaque conseil est enregistré avec sa cote du moment puis vérifié après le match (réussite vs probabilité annoncée, gain pour 1 € par conseil)
- Données : API publique d'ESPN (quelques secondes de décalage possibles avec la TV)
- Les paris restent sur le téléphone, rien n'est envoyé ailleurs

## Installer sur Android

1. Sur le téléphone, ouvrir **[Télécharger l'APK](https://github.com/dadhino77/props-live/releases/latest/download/props-live.apk)**
2. Autoriser Chrome à installer des applis inconnues si Android le demande, puis **Installer**
3. Ouvrir Props Live, accepter les notifications, ajouter ses paris
4. Ajouter le widget : bandeau « Ajoute le widget » dans l'appli, ou appui long sur l'écran d'accueil → Widgets → Props Live

Mises à jour : depuis la 1.3, l'interface et l'analyse se mettent à jour toutes seules (téléchargées depuis GitHub Pages). Un nouvel APK n'est nécessaire que si le widget ou les notifications changent ; l'appli le signale par un bandeau. Il s'installe par-dessus, les paris sont conservés.

## Version web

Sans installer l'APK : https://dadhino77.github.io/props-live/ (installable depuis Chrome, sans widget).

## Structure

| Dossier | Contenu |
|---|---|
| `web/` | L'interface (HTML/CSS/JS sans dépendance). `tips.js` = moteur des conseils. Publiée sur GitHub Pages et embarquée dans l'APK. |
| `android/` | Appli Android en Java : WebView + pont JavaScript, widget, service de suivi en direct, alertes. |

Fonctionnement Android : quand un match sur lequel on a parié est en cours (ou commence dans moins de 10 min), un service au premier plan interroge ESPN toutes les 15 s, met à jour le widget et la notification « Match en cours », puis s'arrête tout seul à la fin des matchs. Un réveil est programmé 5 min avant le prochain coup d'envoi.

## Compiler l'APK

Prérequis : Android Studio (JDK + SDK 35). La clé de signature n'est **pas** dans le dépôt : `android/keystore.properties` pointe vers le fichier `.jks` gardé en local (sans lui, l'APK est signé avec la clé de debug).

```powershell
$env:JAVA_HOME = "C:\Program Files\Android\Android Studio1\jbr"
.\android\gradlew.bat -p android assembleRelease
```

APK produit : `android/app/build/outputs/apk/release/app-release.apk`
