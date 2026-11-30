//! Téléchargement de FFmpeg dans le dossier de Remux (`bin\`), sans winget ni fenêtre de commande.
//! Partagé par l'application et par l'installateur (installer/src-tauri inclut ce fichier).
//!
//! Version fixée : build « essentials » 8.0.1 de gyan.dev (copie GitHub officielle), dont l'empreinte SHA-256
//! est inscrite ci-dessous : un fichier modifié, même sur le serveur, est refusé.
//! Pourquoi pas la toute dernière : à partir de la 9.x, l'encodeur Nvidia exige un pilote 610 ou plus,
//! que les cartes GeForce GTX 10xx (Pascal, pilotes arrêtés à la série 580) n'auront jamais.
//! La 8.0.1 demande un pilote 570 ou plus et contient tous les encodeurs utilisés par Remux.

use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::Path;
use std::time::Duration;

pub const VERSION: &str = "8.0.1";
const ZIP_URL: &str = "https://github.com/GyanD/codexffmpeg/releases/download/8.0.1/ffmpeg-8.0.1-essentials_build.zip";
const ZIP_SHA256: &str = "e2aaeaa0fdbc397d4794828086424d4aaa2102cef1fb6874f6ffd29c0b88b673";
const UA: &str = "Remux-ffmpeg";
/// Fichier posé à côté de ffmpeg.exe : la version installée par Remux.
const MARK: &str = "remux-ffmpeg-version.txt";

/// Le dossier `bin` de Remux contient-il la bonne version de FFmpeg ?
pub fn present(app_dir: &Path) -> bool {
    let bin = app_dir.join("bin");
    bin.join("ffmpeg.exe").is_file()
        && bin.join("ffprobe.exe").is_file()
        && std::fs::read_to_string(bin.join(MARK)).is_ok_and(|v| v.trim() == VERSION)
}

/// Un FFmpeg d'une autre version est-il dans le dossier `bin` de Remux (à remplacer) ?
pub fn outdated(app_dir: &Path) -> bool {
    app_dir.join("bin").join("ffmpeg.exe").is_file() && !present(app_dir)
}

/// Télécharge FFmpeg et range ffmpeg.exe + ffprobe.exe dans `<app_dir>\bin`.
/// `progress(reçu, total)` est appelé pendant le téléchargement.
pub async fn install(app_dir: &Path, progress: impl Fn(u64, Option<u64>)) -> Result<(), String> {
    let http = reqwest::Client::builder()
        .user_agent(UA)
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(1800))
        .build()
        .map_err(|e| e.to_string())?;
    let tmp = std::env::temp_dir().join(format!("remux-ffmpeg-{}.zip", std::process::id()));
    let bin = app_dir.join("bin");
    let res = match download(&http, ZIP_URL, &tmp, ZIP_SHA256, &progress).await {
        Ok(()) => extract(&tmp, &bin),
        Err(e) => Err(e),
    };
    let _ = std::fs::remove_file(&tmp);
    res?;
    std::fs::write(bin.join(MARK), VERSION).map_err(|e| e.to_string())
}

async fn download(http: &reqwest::Client, url: &str, to: &Path, sha: &str, progress: &impl Fn(u64, Option<u64>)) -> Result<(), String> {
    let mut r = http
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Téléchargement de FFmpeg impossible : {e}"))?;
    let total = r.content_length();
    let mut file = std::fs::File::create(to).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut done = 0u64;
    while let Some(chunk) = r.chunk().await.map_err(|e| format!("Téléchargement de FFmpeg interrompu : {e}"))? {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        hash.update(&chunk);
        done += chunk.len() as u64;
        progress(done, total);
    }
    file.flush().map_err(|e| e.to_string())?;
    let got: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if got != sha {
        return Err("Le fichier FFmpeg téléchargé est abîmé (empreinte différente). Réessaie.".into());
    }
    Ok(())
}

/// Sort seulement ffmpeg.exe et ffprobe.exe de l'archive (ffplay et la doc ne servent pas).
/// Chaque fichier est d'abord écrit à côté (.part) puis renommé : un ancien FFmpeg n'est remplacé que par un fichier complet.
fn extract(zip_path: &Path, bin: &Path) -> Result<(), String> {
    let f = std::fs::File::open(zip_path).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(f).map_err(|e| format!("Archive FFmpeg illisible : {e}"))?;
    std::fs::create_dir_all(bin).map_err(|e| e.to_string())?;
    let mut found = 0;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().map_err(|e| e.to_string())?.replace('\\', "/");
        let file = match name.rsplit('/').next() {
            Some(n @ ("ffmpeg.exe" | "ffprobe.exe")) if name.contains("/bin/") => n.to_string(),
            _ => continue,
        };
        let part = bin.join(format!("{file}.part"));
        let mut out = std::fs::File::create(&part).map_err(|e| e.to_string())?;
        std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        drop(out);
        std::fs::rename(&part, bin.join(&file)).map_err(|e| format!("Remplacement de FFmpeg impossible (Remux est-il en train de convertir ?) : {e}"))?;
        found += 1;
    }
    if found < 2 {
        return Err("FFmpeg est introuvable dans l'archive téléchargée.".into());
    }
    Ok(())
}

#[cfg(test)]
mod ffdl_tests {
    /// Vrai téléchargement (≈ 120 Mo) : `cargo test ffdl -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn downloads_the_pinned_ffmpeg() {
        let dir = std::env::temp_dir().join(format!("remux-ffdl-test-{}", std::process::id()));
        // un ancien FFmpeg est détecté comme « à remplacer »
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::write(dir.join("bin").join("ffmpeg.exe"), b"ancien").unwrap();
        assert!(super::outdated(&dir));
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(super::install(&dir, |_, _| {})).unwrap();
        assert!(super::present(&dir));
        assert!(!super::outdated(&dir));
        let out = std::process::Command::new(dir.join("bin").join("ffmpeg.exe")).arg("-version").output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).starts_with("ffmpeg version 8.0.1"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
