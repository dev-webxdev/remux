//! Mise à jour automatique depuis le dépôt GitHub public, versions signées (même principe que MediaManager).
//! Les fichiers de mise à jour sont dans une branche à part (« mises-a-jour ») : latest.json, remux.exe
//! et sa signature, installateur classique de secours. Aucun jeton n'est nécessaire.
use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Url};
use tauri_plugin_updater::{Update, UpdaterExt};

const UPDATES_RAW: &str = "https://raw.githubusercontent.com/dev-webxdev/remux/mises-a-jour/";
const UA: &str = "Remux-updater";

type Res<T> = Result<T, String>;

/// Mise à jour trouvée, en attente de téléchargement.
#[derive(Default)]
pub struct Pending(pub Mutex<Option<Update>>);

/// Mise à jour téléchargée, prête à être appliquée : nouvel exe (remplacement direct) ou installateur de secours.
#[derive(Default)]
pub struct Ready(pub Mutex<Option<Downloaded>>);

pub enum Downloaded {
    /// Nouvel exe vérifié : remplacement direct, sans installateur (Smart App Control bloque souvent
    /// un installateur téléchargé, jamais l'appli elle-même).
    Exe(Vec<u8>),
    /// Installateur classique (installation silencieuse).
    Installer(Update, Vec<u8>),
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateMeta {
    pub version: String,
    pub current: String,
    pub notes: String,
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(15))
        .timeout(std::time::Duration::from_secs(600))
        .user_agent(UA)
        .build()
        .unwrap_or_default()
}

async fn fetch(url: &str) -> Res<Vec<u8>> {
    let r = http().get(url).send().await.map_err(|e| e.to_string())?;
    let r = r.error_for_status().map_err(|e| e.to_string())?;
    Ok(r.bytes().await.map_err(|e| e.to_string())?.to_vec())
}

/// Vérifie la signature (même clé et même format que les mises à jour Tauri).
fn verify(data: &[u8], sig_b64: &str, pubkey_b64: &str) -> Res<()> {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD;
    let pk = String::from_utf8(b64.decode(pubkey_b64.trim()).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let pk = minisign_verify::PublicKey::decode(&pk).map_err(|e| format!("clé publique : {e}"))?;
    let sig = String::from_utf8(b64.decode(sig_b64.trim()).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let sig = minisign_verify::Signature::decode(&sig).map_err(|e| format!("signature : {e}"))?;
    pk.verify(data, &sig, true).map_err(|e| format!("signature invalide : {e}"))
}

fn pubkey(app: &AppHandle) -> String {
    app.config().plugins.0.get("updater").and_then(|u| u["pubkey"].as_str()).unwrap_or_default().to_string()
}

/// Cherche une version plus récente. Ne télécharge rien.
pub async fn check(app: &AppHandle, pending: &Pending) -> Res<Option<UpdateMeta>> {
    // ancien exe gardé par la dernière mise à jour : plus utile
    if let Ok(exe) = std::env::current_exe() {
        let _ = std::fs::remove_file(exe.with_extension("exe.old"));
    }
    let url = Url::parse(&format!("{UPDATES_RAW}latest.json")).map_err(|e| e.to_string())?;
    let updater = app
        .updater_builder()
        .endpoints(vec![url])
        .map_err(|e| e.to_string())?
        .header("User-Agent", UA)
        .map_err(|e| e.to_string())?
        .build()
        .map_err(|e| e.to_string())?;
    let Some(u) = updater.check().await.map_err(|e| e.to_string())? else { return Ok(None) };
    let meta = UpdateMeta { version: u.version.clone(), current: u.current_version.clone(), notes: u.body.clone().unwrap_or_default() };
    *pending.0.lock().unwrap() = Some(u);
    Ok(Some(meta))
}

/// Télécharge la mise à jour en arrière-plan, sans rien interrompre : d'abord le nouvel exe signé, sinon l'installateur.
pub async fn download(app: &AppHandle, pending: &Pending, ready: &Ready) -> Res<()> {
    let u = pending.0.lock().unwrap().take().ok_or("aucune mise à jour en attente")?;
    let key = pubkey(app);
    if !key.is_empty() {
        let exe = async {
            let sig = String::from_utf8(fetch(&format!("{UPDATES_RAW}remux.exe.sig")).await?).map_err(|e| e.to_string())?;
            let bytes = fetch(&format!("{UPDATES_RAW}remux.exe")).await?;
            verify(&bytes, &sig, &key)?;
            Ok::<_, String>(bytes)
        };
        if let Ok(bytes) = exe.await {
            *ready.0.lock().unwrap() = Some(Downloaded::Exe(bytes));
            return Ok(());
        }
    }
    match u.download(|_, _| {}, || {}).await {
        Ok(bytes) => {
            *ready.0.lock().unwrap() = Some(Downloaded::Installer(u, bytes));
            Ok(())
        }
        Err(e) => {
            // raté (réseau) : la mise à jour reste en attente pour un nouvel essai
            pending.0.lock().unwrap().get_or_insert(u);
            Err(e.to_string())
        }
    }
}

pub fn is_ready(ready: &Ready) -> bool {
    ready.0.lock().unwrap().is_some()
}

/// Remplace l'exe en cours d'exécution (Windows autorise à renommer un exe lancé).
fn swap_exe(bytes: &[u8]) -> std::io::Result<std::path::PathBuf> {
    let exe = std::env::current_exe()?;
    let new = exe.with_extension("exe.new");
    let old = exe.with_extension("exe.old");
    std::fs::write(&new, bytes)?;
    let _ = std::fs::remove_file(&old);
    std::fs::rename(&exe, &old)?;
    if let Err(e) = std::fs::rename(&new, &exe) {
        let _ = std::fs::rename(&old, &exe);
        return Err(e);
    }
    Ok(exe)
}

/// Lance un petit script PowerShell invisible. Le chemin de l'exe passe par une variable d'environnement
/// (REMUX_EXE), jamais dans le texte du script : aucun caractère du chemin ne peut casser le script.
fn hidden_powershell(script: &str, exe: &std::path::Path) {
    let mut c = std::process::Command::new("powershell");
    c.env("REMUX_EXE", exe);
    c.args(["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", script]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP : survit à la fermeture de l'appli
        c.creation_flags(0x0800_0000 | 0x0000_0200);
    }
    let _ = c.spawn();
}

/// Installe la mise à jour téléchargée, en silence. L'appli se ferme ; `restart` la relance ensuite.
pub fn apply(ready: &Ready, restart: bool) -> Res<()> {
    let Some(d) = ready.0.lock().unwrap().take() else { return Ok(()) };
    match d {
        Downloaded::Exe(bytes) => {
            let exe = swap_exe(&bytes).map_err(|e| e.to_string())?;
            if restart {
                hidden_powershell("Start-Sleep -Milliseconds 1200; Start-Process -FilePath $env:REMUX_EXE", &exe);
            }
            std::process::exit(0);
        }
        Downloaded::Installer(u, bytes) => {
            if restart {
                // attend que l'installateur ait remplacé l'appli, puis la relance
                if let Ok(exe) = std::env::current_exe() {
                    hidden_powershell(
                        "$exe=$env:REMUX_EXE; $t0=(Get-Item -LiteralPath $exe).LastWriteTime; for($i=0;$i -lt 180;$i++){ Start-Sleep -Milliseconds 700; try { if ((Get-Item -LiteralPath $exe).LastWriteTime -ne $t0) { Start-Sleep 2; Start-Process -FilePath $exe; break } } catch {} }",
                        &exe,
                    );
                }
            }
            u.install(bytes).map_err(|e| e.to_string())
        }
    }
}

/// Après une mise à jour : la fiche de Paramètres → Applications garde la bonne version, et ouvre
/// toujours notre désinstalleur (l'installateur classique de secours la remet sur le sien).
#[cfg(windows)]
pub fn fix_uninstall_entry(version: &str) {
    use winreg::enums::*;
    let Ok(key) = winreg::RegKey::predef(HKEY_CURRENT_USER)
        .open_subkey_with_flags(r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Remux", KEY_READ | KEY_WRITE)
    else {
        return;
    };
    // seulement pour une installation existante (jamais une fiche créée par un exe lancé ailleurs)
    let Ok(loc) = key.get_value::<String, _>("InstallLocation") else { return };
    let dir = std::path::PathBuf::from(loc.trim().trim_matches('"'));
    // seulement la copie installée (jamais une ancienne copie lancée depuis un autre dossier)
    let here = std::env::current_exe().ok().and_then(|e| e.parent().map(|p| p.to_path_buf()));
    let same = match (here.and_then(|h| std::fs::canonicalize(h).ok()), std::fs::canonicalize(&dir).ok()) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    };
    if !same {
        return;
    }
    let _ = key.set_value("DisplayVersion", &version);
    let ours = dir.join("Desinstaller Remux.exe");
    if ours.is_file() {
        let _ = key.set_value("UninstallString", &format!("\"{}\" --uninstall", ours.display()));
    }
}

#[cfg(not(windows))]
pub fn fix_uninstall_entry(_version: &str) {}
