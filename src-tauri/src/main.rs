#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ffmpeg;
mod jobs;
mod plan;
mod shellmenu;
mod update;
mod usage;
#[cfg(test)]
mod tests;

use jobs::{JobResult, Jobs, MergeCheck};
use plan::{JobOptions, Plan};
use serde::Serialize;
use std::path::Path;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
struct OpenFiles {
    paths: Vec<String>,
    format: Option<String>,
    preset: Option<String>,
}

struct Startup(Mutex<Option<OpenFiles>>);

fn parse_args(args: &[String]) -> Option<OpenFiles> {
    let (mut format, mut preset, mut paths) = (None, None, Vec::new());
    let mut it = args.iter().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--to" => format = it.next().cloned(),
            "--preset" => preset = it.next().cloned(),
            s if s.starts_with("--") => {}
            _ => paths.push(a.clone()),
        }
    }
    (!paths.is_empty()).then_some(OpenFiles { paths, format, preset })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SystemInfo {
    ffmpeg_found: bool,
    ffmpeg_version: String,
    gpu_name: String,
    encoders: ffmpeg::Encoders,
}

#[tauri::command]
async fn get_system_info() -> SystemInfo {
    let found = ffmpeg::bins().is_ok();
    let encoders = ffmpeg::encoders().await;
    SystemInfo {
        ffmpeg_found: found,
        ffmpeg_version: ffmpeg::version().await,
        gpu_name: ffmpeg::gpu_name(&encoders),
        encoders,
    }
}

fn is_media(p: &Path) -> bool {
    p.extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .map(|e| ffmpeg::VIDEO_EXTS.contains(&e.as_str()) || ffmpeg::AUDIO_EXTS.contains(&e.as_str()))
        .unwrap_or(false)
}

fn walk(p: &Path, out: &mut Vec<String>, depth: u32) {
    if p.is_dir() {
        if depth > 12 {
            return;
        }
        if let Ok(rd) = std::fs::read_dir(p) {
            let mut entries: Vec<_> = rd.flatten().map(|e| e.path()).collect();
            entries.sort();
            for e in entries {
                walk(&e, out, depth + 1);
            }
        }
    } else if p.is_file() && is_media(p) {
        out.push(p.to_string_lossy().into_owned());
    }
}

#[tauri::command]
fn expand_paths(paths: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for p in paths {
        walk(Path::new(&p), &mut out, 0);
    }
    out.dedup();
    out
}

#[tauri::command]
async fn probe(path: String) -> Result<ffmpeg::MediaInfo, String> {
    ffmpeg::probe(&path).await
}

#[tauri::command]
async fn plan_job(path: String, opts: JobOptions) -> Result<Plan, String> {
    let info = ffmpeg::probe(&path).await?;
    let enc = ffmpeg::encoders().await;
    plan::build(&info, &opts, &enc, &|_| false)
}

#[tauri::command]
async fn start_job(app: AppHandle, jobs: State<'_, Arc<Jobs>>, id: String, path: String, opts: JobOptions) -> Result<JobResult, String> {
    jobs::start_job(app, jobs.inner().clone(), id, path, opts).await
}

#[tauri::command]
fn cancel_job(jobs: State<'_, Arc<Jobs>>, id: String) {
    jobs.cancel(&id);
}

#[tauri::command]
fn pause_job(jobs: State<'_, Arc<Jobs>>, id: String) {
    jobs.set_paused(&id, true);
}

#[tauri::command]
fn resume_job(jobs: State<'_, Arc<Jobs>>, id: String) {
    jobs.set_paused(&id, false);
}

#[tauri::command]
async fn frame_at(path: String, time: f64, width: u32) -> Result<String, String> {
    jobs::frame_at(path, time, width).await
}

#[tauri::command]
async fn check_merge(paths: Vec<String>) -> Result<MergeCheck, String> {
    jobs::check_merge(paths).await
}

#[tauri::command]
async fn start_merge(app: AppHandle, jobs: State<'_, Arc<Jobs>>, id: String, paths: Vec<String>, out_path: String) -> Result<JobResult, String> {
    jobs::start_merge(app, jobs.inner().clone(), id, paths, out_path).await
}

#[tauri::command]
fn get_context_menu() -> bool {
    shellmenu::is_enabled()
}

#[tauri::command]
fn set_context_menu(enabled: bool) -> Result<(), String> {
    shellmenu::set_enabled(enabled)
}

#[tauri::command]
fn reveal(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("explorer.exe")
            .raw_arg(format!("/select,\"{}\"", path.replace('/', "\\")))
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn take_startup_files(state: State<'_, Startup>) -> Option<OpenFiles> {
    state.0.lock().unwrap().take()
}

/// Installe FFmpeg avec winget (action lancée par l'utilisateur depuis l'application).
#[tauri::command]
async fn install_ffmpeg() -> Result<(), String> {
    let status = tokio::process::Command::new("winget")
        .args([
            "install", "--id", "Gyan.FFmpeg", "-e", "--silent",
            "--accept-source-agreements", "--accept-package-agreements",
        ])
        .status()
        .await
        .map_err(|e| format!("winget est introuvable : {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("L'installation de FFmpeg a échoué.".into())
    }
}

/// Signal anonyme du jour (version + langue), si l'option « Statistiques anonymes » est active.
#[tauri::command]
async fn usage_ping(app: AppHandle, enabled: bool, lang: String) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let version = app.package_info().version.to_string();
    usage::ping(&dir, enabled, &version, &lang).await;
}

/// Cherche une nouvelle version sur GitHub (rien n'est téléchargé).
#[tauri::command]
async fn check_update(app: AppHandle, pending: State<'_, update::Pending>) -> Result<Option<update::UpdateMeta>, String> {
    update::check(&app, &pending).await
}

/// Télécharge la nouvelle version en arrière-plan.
#[tauri::command]
async fn download_update(app: AppHandle, pending: State<'_, update::Pending>, ready: State<'_, update::Ready>) -> Result<(), String> {
    update::download(&app, &pending, &ready).await
}

/// Applique la version téléchargée (l'appli se ferme, puis se relance si `restart`).
#[tauri::command]
fn apply_update(ready: State<'_, update::Ready>, restart: bool) -> Result<(), String> {
    update::apply(&ready, restart)
}

fn main() {
    // Lancé par l'installateur après une première installation : ajoute le sous-menu du clic droit, sans ouvrir de fenêtre.
    if std::env::args().any(|a| a == "--register-menu") {
        let _ = shellmenu::set_enabled(true);
        return;
    }
    let startup = parse_args(&std::env::args().collect::<Vec<_>>());

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(files) = parse_args(&argv) {
                let _ = app.emit("open-files", files);
            }
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Arc::new(Jobs::default()))
        .manage(Startup(Mutex::new(startup)))
        .manage(update::Pending::default())
        .manage(update::Ready::default())
        .setup(|app| {
            // Détection des encodeurs en tâche de fond dès le lancement.
            tauri::async_runtime::spawn(async {
                ffmpeg::encoders().await;
            });
            let version = app.package_info().version.to_string();
            std::thread::spawn(move || update::fix_uninstall_entry(&version));
            Ok(())
        })
        .on_window_event(|window, event| {
            // Mise à jour téléchargée et pas encore appliquée : installée en silence à la fermeture.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                let ready = window.state::<update::Ready>();
                if update::is_ready(&ready) {
                    let _ = update::apply(&ready, false);
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_system_info,
            expand_paths,
            probe,
            plan_job,
            start_job,
            cancel_job,
            pause_job,
            resume_job,
            frame_at,
            check_merge,
            start_merge,
            get_context_menu,
            set_context_menu,
            reveal,
            take_startup_files,
            install_ffmpeg,
            check_update,
            download_update,
            apply_update,
            usage_ping
        ])
        .run(tauri::generate_context!())
        .expect("erreur au lancement de Remux");
}
