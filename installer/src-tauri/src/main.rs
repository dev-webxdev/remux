// Installateur (et désinstalleur) de Remux : interface au style de l'appli, installation silencieuse en arrière-plan.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

static SETUP: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/setup.exe"));
const VERSION: &str = env!("REMUX_VERSION");
const NO_WINDOW: u32 = 0x0800_0000;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const APP_EXE: &str = "remux.exe";
const UNINSTALLER: &str = "Desinstaller Remux.exe";
const UNINSTALL_KEY: &str = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Remux";
/// Dossier des réglages de l'appli (fenêtre, préférences, historique).
const DATA_DIR: &str = "com.remux.convertisseur";
/// Extensions qui reçoivent le sous-menu « Remux » du clic droit (voir src-tauri/src/shellmenu.rs).
const MENU_EXTS: &[&str] = &[".avi", ".mp4", ".m4v", ".mkv", ".mov", ".webm", ".flv", ".wmv", ".mpg", ".mpeg", ".ts", ".3gp"];

/// Dossier d'installation par défaut (installation silencieuse « utilisateur courant »).
fn install_dir() -> PathBuf {
    PathBuf::from(std::env::var("LOCALAPPDATA").unwrap_or_default()).join("Remux")
}

/// Dossier où l'appli est vraiment installée : celui noté dans le registre par l'installateur d'origine, sinon le dossier par défaut.
fn app_dir() -> PathBuf {
    reg_get("InstallLocation")
        .map(|v| PathBuf::from(v.trim().trim_matches('"')))
        .filter(|p| p.is_absolute() && p.join(APP_EXE).is_file())
        .unwrap_or_else(install_dir)
}

fn installed_exe() -> PathBuf {
    app_dir().join(APP_EXE)
}

fn uninstaller_exe() -> PathBuf {
    app_dir().join(UNINSTALLER)
}

/// Dossier qu'on peut vider sans risque : chemin complet, nommé « Remux », jamais un dossier de premier niveau.
fn safe_to_empty(dir: &Path) -> bool {
    dir.is_absolute()
        && dir.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case("Remux"))
        && dir.parent().is_some_and(|p| p.parent().is_some())
}

fn hidden(program: &str) -> Command {
    let mut c = Command::new(program);
    #[cfg(windows)]
    c.creation_flags(NO_WINDOW);
    c
}

fn reg_get(name: &str) -> Option<String> {
    let o = hidden("reg").args(["query", UNINSTALL_KEY, "/v", name]).output().ok()?;
    parse_reg_value(&String::from_utf8_lossy(&o.stdout), name)
}

/// « ␣␣␣␣InstallLocation␣␣␣␣REG_SZ␣␣␣␣C:\…\Remux » → « C:\…\Remux »
fn parse_reg_value(out: &str, name: &str) -> Option<String> {
    out.lines().find_map(|l| {
        let rest = l.trim_start().strip_prefix(name)?;
        let (_, v) = rest.split_once("REG_SZ").or_else(|| rest.split_once("REG_EXPAND_SZ"))?;
        Some(v.trim().to_string()).filter(|v| !v.is_empty())
    })
}

fn reg_set(name: &str, value: &str) {
    let _ = hidden("reg").args(["add", UNINSTALL_KEY, "/v", name, "/t", "REG_SZ", "/d", value, "/f"]).output();
}

/// Lancé avec « --uninstall » (depuis Paramètres → Applications de Windows) ?
fn uninstall_mode() -> bool {
    std::env::args().any(|a| a.eq_ignore_ascii_case("--uninstall"))
}

fn is_running() -> bool {
    hidden("tasklist")
        .args(["/FI", "IMAGENAME eq remux.exe", "/NH"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("remux.exe"))
        .unwrap_or(false)
}

/// Ferme Remux s'il est ouvert (les conversions en cours sont arrêtées).
fn close_app() {
    if is_running() {
        let _ = hidden("taskkill").args(["/IM", APP_EXE, "/F"]).output();
        std::thread::sleep(std::time::Duration::from_millis(800));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    version: String,
    /// "install" ou "uninstall"
    mode: String,
    installed: bool,
    size_mb: f64,
    running: bool,
}

#[tauri::command]
fn info() -> Info {
    Info {
        version: VERSION.into(),
        mode: if uninstall_mode() { "uninstall".into() } else { "install".into() },
        installed: installed_exe().exists(),
        size_mb: (SETUP.len() as f64 / 1e5).round() / 10.0,
        running: is_running(),
    }
}

/// Ferme Remux s'il est ouvert, puis lance l'installateur intégré en mode silencieux.
#[tauri::command]
async fn install(register_menu: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        // clic droit : proposé (case cochée) seulement à la première installation ;
        // une mise à jour respecte le choix fait dans les Réglages de Remux
        let first_install = !installed_exe().exists();
        close_app();
        let dir = std::env::temp_dir().join(format!("remux-setup-{}", std::process::id()));
        std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let setup = dir.join("Remux-setup.exe");
        std::fs::write(&setup, SETUP).map_err(|e| format!("Écriture impossible : {e}"))?;
        let status = hidden(&setup.to_string_lossy()).arg("/S").status().map_err(|e| format!("Lancement impossible : {e}"));
        let _ = std::fs::remove_dir_all(&dir);
        let status = status?;
        if status.success() && installed_exe().exists() {
            // Paramètres → Applications de Windows ouvrira notre désinstalleur, au même style que l'installateur
            if let Ok(me) = std::env::current_exe() {
                if std::fs::copy(&me, uninstaller_exe()).is_ok() {
                    reg_set("UninstallString", &format!("\"{}\" --uninstall", uninstaller_exe().display()));
                }
            }
            reg_set("DisplayVersion", VERSION);
            reg_set("Publisher", "webXdev");
            if first_install && register_menu {
                let _ = hidden(&installed_exe().to_string_lossy()).arg("--register-menu").status();
            }
            Ok(())
        } else {
            Err(format!("L'installation n'a pas abouti (code {}).", status.code().unwrap_or(-1)))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Désinstalle : ferme l'appli, enlève le clic droit, lance le désinstalleur d'origine sans fenêtre,
/// efface au besoin les réglages (jamais les vidéos), puis se supprime lui-même à la fermeture.
#[tauri::command]
async fn uninstall(delete_data: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        close_app();
        for ext in MENU_EXTS {
            let key = format!(r"HKCU\Software\Classes\SystemFileAssociations\{ext}\shell\Remux");
            let _ = hidden("reg").args(["delete", &key, "/f"]).output();
        }
        let dir = app_dir();
        let nsis = dir.join("uninstall.exe");
        if nsis.exists() {
            let mut c = hidden(&nsis.to_string_lossy());
            // « _?= » doit être écrit tel quel, en dernier : le désinstalleur s'exécute sur place et attend la fin
            #[cfg(windows)]
            c.raw_arg(format!("/S _?={}", dir.display()));
            let st = c.status().map_err(|e| e.to_string())?;
            if !st.success() {
                return Err(format!("La désinstallation n'a pas abouti (code {}).", st.code().unwrap_or(-1)));
            }
        }
        let _ = hidden("reg").args(["delete", UNINSTALL_KEY, "/f"]).output();
        if delete_data {
            for base in ["APPDATA", "LOCALAPPDATA"] {
                if let Some(b) = std::env::var_os(base).map(PathBuf::from).filter(|b| b.is_absolute()) {
                    let _ = std::fs::remove_dir_all(b.join(DATA_DIR));
                }
            }
        }
        if !safe_to_empty(&dir) {
            return Ok(());
        }
        let me = std::env::current_exe().ok();
        for e in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
            let p = e.path();
            if me.as_ref().is_some_and(|m| m.eq(&p)) {
                continue;
            }
            let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
        }
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Le désinstalleur se supprime une fois fermé (un programme ouvert ne peut pas s'effacer lui-même).
fn remove_self_later() {
    let Ok(me) = std::env::current_exe() else { return };
    if !me.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(UNINSTALLER)) {
        return;
    }
    let Some(dir) = me.parent().map(PathBuf::from) else { return };
    // « rmdir » sans /s : le dossier n'est enlevé que s'il est vide
    let cmd = format!("ping 127.0.0.1 -n 3 > nul & del /f /q \"{}\" & rmdir \"{}\"", me.display(), dir.display());
    let _ = hidden("cmd").args(["/C", &cmd]).spawn();
}

#[tauri::command]
fn launch() -> Result<(), String> {
    Command::new(installed_exe()).spawn().map(|_| ()).map_err(|e| format!("Impossible d'ouvrir Remux : {e}"))
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![info, install, uninstall, launch])
        .build(tauri::generate_context!())
        .expect("erreur au lancement de l'installateur")
        .run(|_, e| {
            if let tauri::RunEvent::Exit = e {
                if uninstall_mode() && !installed_exe().exists() {
                    remove_self_later();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registry_value_is_read() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Remux\r\n    InstallLocation    REG_SZ    \"D:\\Apps\\Remux\"\r\n\r\n";
        assert_eq!(parse_reg_value(out, "InstallLocation").as_deref(), Some(r#""D:\Apps\Remux""#));
        assert_eq!(parse_reg_value(out, "DisplayVersion"), None);
    }

    #[test]
    fn only_a_remux_folder_is_emptied() {
        assert!(safe_to_empty(Path::new(r"C:\Users\a\AppData\Local\Remux")));
        assert!(!safe_to_empty(Path::new(r"C:\Remux")), "dossier de premier niveau");
        assert!(!safe_to_empty(Path::new("Remux")), "chemin relatif");
        assert!(!safe_to_empty(Path::new(r"C:\Users\a\Desktop")));
        assert!(!safe_to_empty(Path::new(r"C:\")));
    }
}
