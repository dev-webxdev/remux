//! Téléchargement de FFmpeg dans le dossier de Remux (`bin\`), sans winget ni fenêtre de commande.
//! Partagé par l'application et par l'installateur (installer/src-tauri inclut ce fichier).
//! Source : build « essentials » de gyan.dev (celui que winget installe), téléchargé depuis sa copie sur GitHub
//! (bien plus rapide), sinon depuis gyan.dev, et toujours vérifié par l'empreinte SHA-256 publiée par gyan.dev.

use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

const ZIP_URL: &str = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
const VERSION_URL: &str = "https://www.gyan.dev/ffmpeg/builds/release-version";
const SHA_URL: &str = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip.sha256";
const UA: &str = "Remux-ffmpeg";

/// FFmpeg est-il déjà utilisable sur ce PC ? (dossier `bin` de Remux, PATH, ou installation winget)
pub fn present(app_dir: &Path) -> bool {
    if app_dir.join("bin").join("ffmpeg.exe").is_file() && app_dir.join("bin").join("ffprobe.exe").is_file() {
        return true;
    }
    if let Some(path) = std::env::var_os("PATH") {
        if std::env::split_paths(&path).any(|d| d.join("ffmpeg.exe").is_file() && d.join("ffprobe.exe").is_file()) {
            return true;
        }
    }
    let Some(local) = std::env::var_os("LOCALAPPDATA") else { return false };
    let pkgs = PathBuf::from(local).join(r"Microsoft\WinGet\Packages");
    std::fs::read_dir(pkgs).into_iter().flatten().flatten().any(|p| {
        p.file_name().to_string_lossy().to_lowercase().contains("ffmpeg")
            && std::fs::read_dir(p.path()).into_iter().flatten().flatten().any(|v| v.path().join("bin").join("ffmpeg.exe").is_file())
    })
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
    let expected = http
        .get(SHA_URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("Téléchargement de FFmpeg impossible : {e}"))?
        .text()
        .await
        .map_err(|e| e.to_string())?
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .to_lowercase();
    if expected.len() != 64 {
        return Err("Empreinte de FFmpeg introuvable.".into());
    }

    // même version que l'empreinte : la copie GitHub (rapide) d'abord, gyan.dev ensuite
    let mut urls = Vec::new();
    if let Ok(r) = http.get(VERSION_URL).send().await.and_then(|r| r.error_for_status()) {
        let v = r.text().await.unwrap_or_default().trim().to_string();
        if !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-') {
            urls.push(format!("https://github.com/GyanD/codexffmpeg/releases/download/{v}/ffmpeg-{v}-essentials_build.zip"));
        }
    }
    urls.push(ZIP_URL.to_string());

    let tmp = std::env::temp_dir().join(format!("remux-ffmpeg-{}.zip", std::process::id()));
    let mut res = Err(String::new());
    for url in &urls {
        res = download(&http, url, &tmp, &expected, &progress).await;
        if res.is_ok() {
            break;
        }
    }
    let res = res.and_then(|_| extract(&tmp, &app_dir.join("bin")));
    let _ = std::fs::remove_file(&tmp);
    res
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
        std::fs::rename(&part, bin.join(&file)).map_err(|e| e.to_string())?;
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
    fn downloads_a_working_ffmpeg() {
        let dir = std::env::temp_dir().join(format!("remux-ffdl-test-{}", std::process::id()));
        let rt = tokio::runtime::Runtime::new().unwrap();
        rt.block_on(super::install(&dir, |d, t| if d % (20 << 20) < 65536 { println!("{} / {:?} Mo", d >> 20, t.map(|t| t >> 20)) })).unwrap();
        assert!(super::present(&dir));
        let out = std::process::Command::new(dir.join("bin").join("ffmpeg.exe")).arg("-version").output().unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).starts_with("ffmpeg version"));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
