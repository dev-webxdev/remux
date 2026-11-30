<div align="center">

<img src="docs/img/logo.png" alt="Logo Remux" width="96" height="96">

# Remux

**Le moyen le plus rapide de convertir tes vidéos sous Windows.**<br>
AVI, MP4, MKV, MOV, WebM, GIF, MP3… Gratuit, sans pub, sans filigrane, 100 % local.

[![Latest version](https://img.shields.io/github/v/release/dev-webxdev/remux?style=for-the-badge&color=B79CF5&label=version)](https://github.com/dev-webxdev/remux/releases/latest)
[![Downloads](https://img.shields.io/github/downloads/dev-webxdev/remux/total?style=for-the-badge&color=2a2a2a&label=downloads)](https://github.com/dev-webxdev/remux/releases)
[![Windows 10 | 11](https://img.shields.io/badge/Windows-10%20%7C%2011-2a2a2a?style=for-the-badge)](#)
[![Free](https://img.shields.io/badge/price-free-3fcf6e?style=for-the-badge)](#)

[**⬇ Télécharger**](https://github.com/dev-webxdev/remux/releases/latest) &nbsp;·&nbsp;
[Nouveautés](https://github.com/dev-webxdev/remux/releases) &nbsp;·&nbsp;
[Signaler un bug](https://github.com/dev-webxdev/remux/issues/new/choose) &nbsp;·&nbsp;
[🇬🇧 English version](README.md)

</div>

---

## ✨ Pourquoi Remux ?

- **⚡ Remux d'abord** : quand le codec est déjà compatible avec le format voulu, les flux sont copiés sans réencodage (un film entier en environ une seconde).
- **🎧 Audio seul** : si seul le son est incompatible, la vidéo est copiée et seul le son est réencodé.
- **🎮 Carte graphique** : Nvidia (NVENC), Intel (Quick Sync) et AMD (AMF) détectés automatiquement. Si la carte échoue, Remux recommence avec le processeur.
- **📂 Glisser-déposer** de fichiers ou de dossiers entiers, dans une file parallèle avec vraie pause.
- **🎯 Préréglages simples** : Compatible tout appareil, Petit fichier (H.265), Qualité max, WhatsApp / Discord (taille limite).
- **⏱ Estimations** du temps et de la taille avant de lancer.
- **✂️ Couper / rogner**, **🔗 fusionner**, et **🖱 clic droit dans l'Explorateur**.
- **🔒 Privé** : tout reste sur ton PC. Pas de compte, pas de pub, pas de filigrane.

## 📥 Installation

1. Télécharge **Remux-Installer** dans la [dernière version](https://github.com/dev-webxdev/remux/releases/latest).
2. Lance-le : pas besoin de droits administrateur.
3. Remux utilise **FFmpeg**. S'il n'est pas sur ton PC, l'accueil l'installe en un clic.

## ❓ FAQ

**C'est vraiment gratuit ?** Oui. Pas de pub, pas de filigrane, pas de compte.<br>
**Mes vidéos sont-elles envoyées quelque part ?** Non. Tout se passe sur ton PC.<br>
**Pourquoi c'est si rapide ?** Remux évite de réencoder dès que possible, et utilise ta carte graphique quand il le faut.<br>
**Windows affiche « éditeur inconnu ».** Clique sur *Informations complémentaires* → *Exécuter quand même*. L'installateur est compilé et publié automatiquement par GitHub à partir de ce dépôt.

## 🛠 Développement
### Prérequis

- Rust (stable), Node.js, et les outils de compilation C++ de Visual Studio.
- FFmpeg : Remux le cherche à côté de l'exécutable (`bin\ffmpeg.exe`), dans le PATH, puis dans les installations winget. S'il manque, l'écran Réglages propose de l'installer avec winget (`Gyan.FFmpeg`).

### Commandes

```powershell
npm install
npm run dev      # lance l'application en mode développement
npm run build    # crée l'installateur dans src-tauri/target/release/bundle/nsis
```

Tests de conversion de bout en bout (sur un dossier de vidéos d'exemple) :

```powershell
$env:REMUX_TEST_MEDIA = "C:\chemin\vers\videos"; cargo test --manifest-path src-tauri/Cargo.toml -- --nocapture
```

### Ligne de commande

```
remux.exe --to mp4 "C:\Vidéos\film.avi"
remux.exe --to mp4 --preset share "C:\Vidéos\clip.mov"
```

Si Remux est déjà ouvert, les fichiers sont ajoutés à la file de la fenêtre existante.

### Organisation

- `src/` : interface (HTML, CSS, JavaScript sans framework)
- `src-tauri/src/ffmpeg.rs` : localisation de FFmpeg, analyse des fichiers, détection des encodeurs
- `src-tauri/src/plan.rs` : choix de la méthode la plus rapide et construction de la commande
- `src-tauri/src/jobs.rs` : exécution, progression, pause, annulation, fusion, images d'aperçu
- `src-tauri/src/shellmenu.rs` : sous-menu du clic droit (registre utilisateur, sans droits administrateur)
- `design/` : maquettes validées

### Publier une version

```powershell
.\publier.ps1 -Notes "Ce qui change"
```

GitHub compile l'installateur et le publie dans les Releases (environ 10 minutes).

---

<div align="center">© 2026 webXdev · Tous droits réservés</div>
