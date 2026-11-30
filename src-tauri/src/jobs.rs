//! Exécution des conversions : file avec limites de parallélisme, progression,
//! pause (suspension du processus), annulation et repli automatique sur le processeur.

use crate::ffmpeg::{self, Encoders};
use crate::plan::{self, JobOptions, Method, Plan};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::sync::{Notify, Semaphore};

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub id: String,
    pub pct: f64,
    pub speed: f64,
    pub eta_seconds: Option<f64>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct JobResult {
    pub out_path: String,
    pub seconds: f64,
    pub bytes: u64,
}

#[derive(Default)]
struct Handle {
    cancel: Arc<Notify>,
    cancelled: bool,
    paused: bool,
    process: Option<usize>,
}

pub struct Jobs {
    handles: Mutex<HashMap<String, Handle>>,
    /// Journal des conversions en cours (fichier JSON) : permet de les reprendre si Remux est fermé par erreur.
    journal: Mutex<Option<PathBuf>>,
    reserved: Mutex<HashSet<PathBuf>>,
    copy_slots: Arc<Semaphore>,
    gpu_slots: Arc<Semaphore>,
    cpu_slots: Arc<Semaphore>,
}

impl Default for Jobs {
    fn default() -> Self {
        let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
        Jobs {
            handles: Mutex::new(HashMap::new()),
            journal: Mutex::new(None),
            reserved: Mutex::new(HashSet::new()),
            copy_slots: Arc::new(Semaphore::new(4)),
            gpu_slots: Arc::new(Semaphore::new(2)),
            cpu_slots: Arc::new(Semaphore::new(if cores >= 12 { 2 } else { 1 })),
        }
    }
}

#[cfg(windows)]
#[link(name = "ntdll")]
extern "system" {
    fn NtSuspendProcess(handle: isize) -> i32;
    fn NtResumeProcess(handle: isize) -> i32;
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
    fn TerminateProcess(handle: isize, code: u32) -> i32;
}

fn norm(p: &Path) -> PathBuf {
    PathBuf::from(p.to_string_lossy().to_lowercase())
}

/// Conversion interrompue (Remux fermé pendant qu'elle tournait), à proposer de reprendre.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Interrupted {
    pub path: String,
    pub opts: JobOptions,
    /// Fichier de sortie à moitié écrit (supprimé au démarrage suivant)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    out: Option<String>,
}

impl Jobs {
    /// À appeler au démarrage : fichier du journal dans le dossier de données de l'appli.
    pub fn set_journal(&self, file: PathBuf) {
        *self.journal.lock().unwrap() = Some(file);
    }

    fn journal_edit(&self, f: impl FnOnce(&mut HashMap<String, Interrupted>)) {
        let guard = self.journal.lock().unwrap();
        let Some(file) = guard.as_ref() else { return };
        let mut map: HashMap<String, Interrupted> =
            std::fs::read(file).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        f(&mut map);
        if map.is_empty() {
            let _ = std::fs::remove_file(file);
        } else if let Ok(json) = serde_json::to_vec(&map) {
            if let Some(dir) = file.parent() {
                let _ = std::fs::create_dir_all(dir);
            }
            let tmp = file.with_extension("tmp");
            if std::fs::write(&tmp, json).is_ok() {
                let _ = std::fs::rename(&tmp, file);
            }
        }
    }

    fn journal_start(&self, id: &str, path: &str, opts: &JobOptions, out: &Path) {
        let e = Interrupted { path: path.into(), opts: opts.clone(), out: Some(out.to_string_lossy().into_owned()) };
        self.journal_edit(|m| {
            m.insert(id.to_string(), e);
        });
    }

    fn journal_end(&self, id: &str) {
        self.journal_edit(|m| {
            m.remove(id);
        });
    }

    /// Conversions interrompues lors de la dernière fermeture : supprime leurs fichiers à moitié écrits,
    /// vide le journal et les renvoie à l'interface (qui propose de les reprendre).
    pub fn take_interrupted(&self) -> Vec<Interrupted> {
        let mut out = Vec::new();
        self.journal_edit(|m| {
            for (_, mut e) in m.drain() {
                if let Some(o) = e.out.take() {
                    let _ = std::fs::remove_file(o);
                }
                if Path::new(&e.path).is_file() {
                    out.push(e);
                }
            }
        });
        out
    }

    fn register(&self, id: &str) -> Arc<Notify> {
        let mut h = self.handles.lock().unwrap();
        let entry = h.entry(id.to_string()).or_default();
        entry.cancelled = false;
        entry.cancel.clone()
    }

    fn is_cancelled(&self, id: &str) -> bool {
        self.handles.lock().unwrap().get(id).map(|h| h.cancelled).unwrap_or(false)
    }

    fn set_process(&self, id: &str, raw: Option<usize>) {
        let mut h = self.handles.lock().unwrap();
        if let Some(e) = h.get_mut(id) {
            e.process = raw;
            #[cfg(windows)]
            if let (Some(p), true) = (raw, e.paused) {
                unsafe { NtSuspendProcess(p as isize) };
            }
        }
    }

    /// Une conversion ou une fusion est-elle en cours (ou en attente) ?
    pub fn busy(&self) -> bool {
        !self.handles.lock().unwrap().is_empty()
    }

    /// Arrête tous les FFmpeg lancés (avant une fermeture brutale de l'appli, sinon ils continueraient seuls).
    pub fn kill_all(&self) {
        let h = self.handles.lock().unwrap();
        for e in h.values() {
            #[cfg(windows)]
            if let Some(p) = e.process {
                unsafe {
                    if e.paused {
                        NtResumeProcess(p as isize);
                    }
                    TerminateProcess(p as isize, 1);
                }
            }
        }
    }

    fn finish(&self, id: &str) {
        self.handles.lock().unwrap().remove(id);
    }

    pub fn cancel(&self, id: &str) {
        let mut h = self.handles.lock().unwrap();
        if let Some(e) = h.get_mut(id) {
            e.cancelled = true;
            #[cfg(windows)]
            if let (Some(p), true) = (e.process, e.paused) {
                unsafe { NtResumeProcess(p as isize) };
            }
            e.cancel.notify_waiters();
            e.cancel.notify_one();
        }
    }

    pub fn set_paused(&self, id: &str, paused: bool) {
        let mut h = self.handles.lock().unwrap();
        if let Some(e) = h.get_mut(id) {
            if e.paused == paused {
                return;
            }
            e.paused = paused;
            #[cfg(windows)]
            if let Some(p) = e.process {
                unsafe {
                    if paused {
                        NtSuspendProcess(p as isize);
                    } else {
                        NtResumeProcess(p as isize);
                    }
                }
            }
        }
    }

    fn is_paused(&self, id: &str) -> bool {
        self.handles.lock().unwrap().get(id).map(|h| h.paused).unwrap_or(false)
    }

    fn plan_reserved(&self, info: &ffmpeg::MediaInfo, opts: &JobOptions, enc: &Encoders) -> Result<Plan, String> {
        let mut reserved = self.reserved.lock().unwrap();
        let p = plan::build(info, opts, enc, &|p: &Path| reserved.contains(&norm(p)))?;
        reserved.insert(norm(Path::new(&p.out_path)));
        Ok(p)
    }

    fn release(&self, out: &str) {
        self.reserved.lock().unwrap().remove(&norm(Path::new(out)));
    }

    fn slots(&self, m: Method) -> Arc<Semaphore> {
        match m {
            Method::Remux | Method::Audio => self.copy_slots.clone(),
            Method::Gpu => self.gpu_slots.clone(),
            Method::Cpu => self.cpu_slots.clone(),
        }
    }
}

fn friendly_error(log: &str) -> String {
    let last = log.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    let l = log.to_lowercase();
    if l.contains("no space left") {
        "Plus de place sur le disque.".into()
    } else if l.contains("permission denied") || l.contains("access is denied") {
        "Accès refusé au dossier de destination.".into()
    } else if l.contains("invalid data found") {
        "Le fichier source semble endommagé.".into()
    } else if last.is_empty() {
        "La conversion a échoué.".into()
    } else {
        format!("La conversion a échoué : {last}")
    }
}

/// Lance FFmpeg avec les arguments donnés et suit sa progression.
async fn run_ffmpeg(
    app: &AppHandle,
    jobs: &Jobs,
    id: &str,
    args: &[String],
    duration: f64,
    cancel: &Notify,
) -> Result<(), String> {
    let b = ffmpeg::bins()?;
    let mut child = ffmpeg::command(&b.ffmpeg)
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Impossible de lancer FFmpeg : {e}"))?;

    #[cfg(windows)]
    jobs.set_process(id, child.raw_handle().map(|h| h as usize));
    #[cfg(not(windows))]
    jobs.set_process(id, None);

    let stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr.read_to_end(&mut buf).await;
        String::from_utf8_lossy(&buf).into_owned()
    });

    let app2 = app.clone();
    let id2 = id.to_string();
    let progress_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut out_time = 0.0f64;
        let mut speed = 0.0f64;
        let mut speeds: VecDeque<f64> = VecDeque::new();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        while let Ok(Some(line)) = lines.next_line().await {
            if let Some(v) = line.strip_prefix("out_time_us=").or_else(|| line.strip_prefix("out_time_ms=")) {
                if let Ok(us) = v.trim().parse::<f64>() {
                    out_time = (us / 1_000_000.0).max(0.0);
                }
            } else if let Some(v) = line.strip_prefix("speed=") {
                if let Ok(x) = v.trim().trim_end_matches('x').parse::<f64>() {
                    speeds.push_back(x);
                    if speeds.len() > 8 {
                        speeds.pop_front();
                    }
                    speed = speeds.iter().sum::<f64>() / speeds.len() as f64;
                }
            } else if line.starts_with("progress=") && last_emit.elapsed() >= Duration::from_millis(200) {
                last_emit = Instant::now();
                let pct = if duration > 0.0 { (out_time / duration * 100.0).clamp(0.0, 99.9) } else { 0.0 };
                let eta = (speed > 0.0 && duration > 0.0).then(|| ((duration - out_time).max(0.0)) / speed);
                let _ = app2.emit("job-progress", Progress { id: id2.clone(), pct, speed, eta_seconds: eta });
            }
        }
    });

    let status = tokio::select! {
        s = child.wait() => Some(s),
        _ = cancel.notified() => None,
    };
    jobs.set_process(id, None);
    let status = match status {
        Some(s) => s.map_err(|e| e.to_string())?,
        None => {
            let _ = child.kill().await;
            progress_task.abort();
            return Err("cancelled".into());
        }
    };
    let _ = progress_task.await;
    let log = err_task.await.unwrap_or_default();
    if jobs.is_cancelled(id) {
        return Err("cancelled".into());
    }
    if status.success() {
        Ok(())
    } else {
        Err(friendly_error(&log))
    }
}

async fn acquire(sem: Arc<Semaphore>, cancel: &Notify) -> Option<tokio::sync::OwnedSemaphorePermit> {
    tokio::select! {
        p = sem.acquire_owned() => p.ok(),
        _ = cancel.notified() => None,
    }
}

fn emit_done(app: &AppHandle, id: &str) {
    let _ = app.emit("job-progress", Progress { id: id.to_string(), pct: 100.0, speed: 0.0, eta_seconds: Some(0.0) });
}

pub async fn start_job(app: AppHandle, jobs: Arc<Jobs>, id: String, path: String, opts: JobOptions) -> Result<JobResult, String> {
    let cancel = jobs.register(&id);
    let result = start_job_inner(&app, &jobs, &id, &path, opts, &cancel).await;
    // terminée, ratée ou annulée : plus rien à reprendre
    jobs.journal_end(&id);
    jobs.finish(&id);
    result
}

async fn start_job_inner(
    app: &AppHandle,
    jobs: &Arc<Jobs>,
    id: &str,
    path: &str,
    opts: JobOptions,
    cancel: &Notify,
) -> Result<JobResult, String> {
    let info = ffmpeg::probe(path).await?;
    let enc = ffmpeg::encoders().await;
    let mut plan = jobs.plan_reserved(&info, &opts, &enc)?;
    jobs.journal_start(id, path, &opts, Path::new(&plan.out_path));

    let Some(permit) = acquire(jobs.slots(plan.method), cancel).await else {
        jobs.release(&plan.out_path);
        return Err("cancelled".into());
    };
    // Une pause demandée pendant l'attente : on attend la reprise avant de démarrer.
    while jobs.is_paused(id) && !jobs.is_cancelled(id) {
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    if jobs.is_cancelled(id) {
        jobs.release(&plan.out_path);
        return Err("cancelled".into());
    }

    let started = Instant::now();
    let mut res = run_ffmpeg(app, jobs, id, &plan.args, plan.out_duration, cancel).await;
    drop(permit);

    let failed = |r: &Result<(), String>| matches!(r, Err(e) if e != "cancelled");
    let to_ffmpeg_aac = |args: &mut Vec<String>| {
        for a in args.iter_mut().filter(|a| *a == "aac_mf") {
            *a = "aac".into();
        }
    };

    // 0. La lecture « tout sur la carte graphique » a échoué (vidéo 10 bits, format non pris en charge…) ?
    //    Même encodage, avec la lecture automatique (la carte graphique choisit, sinon le processeur).
    if failed(&res) && plan.args.iter().any(|a| a == "-hwaccel_output_format") {
        let _ = std::fs::remove_file(&plan.out_path);
        if let Some(i) = plan.args.iter().position(|a| a == "-hwaccel") {
            plan.args.splice(i..i + 4, ["-hwaccel".to_string(), "auto".to_string()]);
        }
        res = match acquire(jobs.slots(plan.method), cancel).await {
            Some(p) => {
                let r = run_ffmpeg(app, jobs, id, &plan.args, plan.out_duration, cancel).await;
                drop(p);
                r
            }
            None => Err("cancelled".into()),
        };
    }

    // 1. L'encodeur AAC de Windows a refusé (débit ou nombre de canaux) ? Même méthode, avec l'AAC de FFmpeg.
    let mut aac_fallback = false;
    if failed(&res) && plan.args.iter().any(|a| a == "aac_mf") {
        aac_fallback = true;
        let _ = std::fs::remove_file(&plan.out_path);
        to_ffmpeg_aac(&mut plan.args);
        res = match acquire(jobs.slots(plan.method), cancel).await {
            Some(p) => {
                let r = run_ffmpeg(app, jobs, id, &plan.args, plan.out_duration, cancel).await;
                drop(p);
                r
            }
            None => Err("cancelled".into()),
        };
    }

    // 2. La carte graphique a refusé ? On recommence avec le processeur.
    if failed(&res) && plan.method == Method::Gpu {
        let _ = std::fs::remove_file(&plan.out_path);
        jobs.release(&plan.out_path);
        let mut cpu = opts.clone();
        cpu.cpu_only = true;
        plan = jobs.plan_reserved(&info, &cpu, &enc)?;
        jobs.journal_start(id, path, &opts, Path::new(&plan.out_path));
        if aac_fallback {
            to_ffmpeg_aac(&mut plan.args);
        }
        res = match acquire(jobs.slots(plan.method), cancel).await {
            Some(p) => {
                let r = run_ffmpeg(app, jobs, id, &plan.args, plan.out_duration, cancel).await;
                drop(p);
                r
            }
            None => Err("cancelled".into()),
        };
    }

    jobs.release(&plan.out_path);
    match res {
        Ok(()) => {
            emit_done(app, id);
            let bytes = std::fs::metadata(&plan.out_path).map(|m| m.len()).unwrap_or(0);
            Ok(JobResult { out_path: plan.out_path, seconds: started.elapsed().as_secs_f64(), bytes })
        }
        Err(e) => {
            let _ = std::fs::remove_file(&plan.out_path);
            Err(e)
        }
    }
}

// ---------------------------------------------------------------------------
// Fusion

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergeCheck {
    pub compatible: bool,
    pub reason: String,
    pub total_duration: f64,
    pub est_bytes: f64,
}

async fn probe_all(paths: &[String]) -> Result<Vec<ffmpeg::MediaInfo>, String> {
    let mut v = Vec::with_capacity(paths.len());
    for p in paths {
        v.push(ffmpeg::probe(p).await?);
    }
    Ok(v)
}

fn compat_reason(infos: &[ffmpeg::MediaInfo]) -> Option<String> {
    let first = infos.first()?;
    for i in &infos[1..] {
        match (&first.video, &i.video) {
            (Some(a), Some(b)) => {
                if a.codec != b.codec {
                    return Some(format!("{} n'utilise pas le même codec vidéo.", i.name));
                }
                if a.width != b.width || a.height != b.height {
                    return Some(format!("{} n'a pas la même définition ({}×{}).", i.name, b.width, b.height));
                }
                if (a.fps - b.fps).abs() > 0.05 {
                    return Some(format!("{} n'a pas la même cadence d'images.", i.name));
                }
                if a.pix_fmt != b.pix_fmt {
                    return Some(format!("{} n'a pas le même format de couleur.", i.name));
                }
            }
            (None, None) => {}
            _ => return Some(format!("{} n'a pas le même type de contenu.", i.name)),
        }
        match (&first.audio, &i.audio) {
            (Some(a), Some(b)) => {
                if a.codec != b.codec || a.sample_rate != b.sample_rate || a.channels != b.channels {
                    return Some(format!("{} n'a pas le même format de son.", i.name));
                }
            }
            (None, None) => {}
            _ => return Some(format!("{} n'a pas de piste son, contrairement aux autres.", i.name)),
        }
    }
    None
}

pub async fn check_merge(paths: Vec<String>) -> Result<MergeCheck, String> {
    if paths.len() < 2 {
        return Ok(MergeCheck { compatible: false, reason: "Ajoute au moins deux clips.".into(), total_duration: 0.0, est_bytes: 0.0 });
    }
    let infos = probe_all(&paths).await?;
    let total: f64 = infos.iter().map(|i| i.duration).sum();
    let bytes: f64 = infos.iter().map(|i| i.size_bytes as f64).sum();
    let reason = compat_reason(&infos);
    Ok(MergeCheck {
        compatible: reason.is_none(),
        reason: reason.unwrap_or_else(|| "Même codec, même définition et même son : aucun réencodage.".into()),
        total_duration: total,
        est_bytes: bytes,
    })
}

fn concat_escape(p: &str) -> String {
    p.replace('\'', "'\\''")
}

pub async fn start_merge(app: AppHandle, jobs: Arc<Jobs>, id: String, paths: Vec<String>, out_path: String) -> Result<JobResult, String> {
    let cancel = jobs.register(&id);
    // un fichier déjà là n'est jamais supprimé en cas d'échec : seulement celui que la fusion a créé
    let existed = Path::new(&out_path).exists();
    let r = merge_inner(&app, &jobs, &id, &paths, &out_path, &cancel).await;
    jobs.finish(&id);
    if r.is_err() && !existed {
        let _ = std::fs::remove_file(&out_path);
    }
    r
}

async fn merge_inner(app: &AppHandle, jobs: &Arc<Jobs>, id: &str, paths: &[String], out_path: &str, cancel: &Notify) -> Result<JobResult, String> {
    if paths.len() < 2 {
        return Err("Ajoute au moins deux clips.".into());
    }
    let same = |a: &str, b: &str| match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(x), Ok(y)) => x == y,
        _ => a.eq_ignore_ascii_case(b),
    };
    if paths.iter().any(|p| same(p, out_path)) {
        return Err("Le fichier de sortie ne peut pas être l'un des clips.".into());
    }
    let infos = probe_all(paths).await?;
    let total: f64 = infos.iter().map(|i| i.duration).sum();
    let enc = ffmpeg::encoders().await;
    let ext = Path::new(out_path).extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_else(|| "mp4".into());

    let mut args: Vec<String> = ["-hide_banner", "-nostdin", "-y", "-loglevel", "error", "-progress", "pipe:1", "-nostats"]
        .iter()
        .map(|s| s.to_string())
        .collect();
    let mut list_file: Option<PathBuf> = None;
    let method;

    if compat_reason(&infos).is_none() {
        let list = std::env::temp_dir().join(format!("remux-concat-{id}.txt"));
        let body: String = paths.iter().map(|p| format!("file '{}'\n", concat_escape(p))).collect();
        std::fs::write(&list, body).map_err(|e| e.to_string())?;
        args.extend(["-f", "concat", "-safe", "0", "-i"].map(String::from));
        args.push(list.to_string_lossy().into_owned());
        args.extend(["-map", "0:v?", "-map", "0:a?", "-c", "copy"].map(String::from));
        if infos[0].video.as_ref().map(|v| v.codec == "hevc").unwrap_or(false) && matches!(ext.as_str(), "mp4" | "mov" | "m4v") {
            args.extend(["-tag:v", "hvc1"].map(String::from));
        }
        list_file = Some(list);
        method = Method::Remux;
    } else {
        // Normalisation sur le premier clip puis réencodage.
        let v0 = infos.iter().find_map(|i| i.video.clone()).ok_or("Aucun clip ne contient d'image.")?;
        let (w, h, fps) = (v0.width & !1, v0.height & !1, v0.fps);
        let all_audio = infos.iter().all(|i| i.audio.is_some());
        let mut fc = String::new();
        for (k, (p, i)) in paths.iter().zip(&infos).enumerate() {
            args.extend(["-i".to_string(), p.clone()]);
            let vi = i.video.as_ref().ok_or_else(|| format!("{} ne contient pas d'image.", i.name))?;
            fc.push_str(&format!(
                "[{k}:{}]scale={w}:{h}:force_original_aspect_ratio=decrease,pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps:.3},format=yuv420p[v{k}];",
                vi.index
            ));
            if all_audio {
                fc.push_str(&format!(
                    "[{k}:{}]aresample=48000,aformat=channel_layouts=stereo[a{k}];",
                    i.audio.as_ref().unwrap().index
                ));
            }
        }
        for k in 0..infos.len() {
            fc.push_str(&format!("[v{k}]"));
            if all_audio {
                fc.push_str(&format!("[a{k}]"));
            }
        }
        fc.push_str(&format!("concat=n={}:v=1:a={}[v]", infos.len(), if all_audio { 1 } else { 0 }));
        if all_audio {
            fc.push_str("[a]");
        }
        args.extend(["-filter_complex".to_string(), fc, "-map".into(), "[v]".into()]);
        if all_audio {
            args.extend(["-map", "[a]"].map(String::from));
        }
        let target = match ext.as_str() {
            "avi" => plan::VCodec::Xvid,
            "webm" => if enc.av1.is_some() { plan::VCodec::Av1 } else { plan::VCodec::Vp9 },
            _ => plan::VCodec::H264,
        };
        let kbps = plan::target_kbps(w, h, fps, target, "all");
        let gpu = match target {
            plan::VCodec::H264 => enc.h264.clone(),
            plan::VCodec::Av1 => enc.av1.clone(),
            _ => None,
        };
        method = if gpu.is_some() { Method::Gpu } else { Method::Cpu };
        args.extend(merge_encoder_args(target, gpu.as_deref(), kbps, &ext));
        if all_audio {
            match ext.as_str() {
                "avi" => args.extend(["-c:a", "libmp3lame", "-b:a", "192k"].map(String::from)),
                "webm" => args.extend(["-c:a", "libopus", "-b:a", "160k", "-af", plan::OPUS_LAYOUTS].map(String::from)),
                _ => args.extend(["-c:a", "aac", "-b:a", "192k"].map(String::from)),
            }
        }
    }
    args.push(out_path.to_string());

    let Some(permit) = acquire(jobs.slots(method), cancel).await else {
        return Err("cancelled".into());
    };
    let started = Instant::now();
    let res = run_ffmpeg(app, jobs, id, &args, total, cancel).await;
    drop(permit);
    if let Some(l) = list_file {
        let _ = std::fs::remove_file(l);
    }
    res?;
    emit_done(app, id);
    Ok(JobResult {
        out_path: out_path.to_string(),
        seconds: started.elapsed().as_secs_f64(),
        bytes: std::fs::metadata(out_path).map(|m| m.len()).unwrap_or(0),
    })
}

fn merge_encoder_args(target: plan::VCodec, gpu: Option<&str>, kbps: f64, ext: &str) -> Vec<String> {
    let k = |v: f64| format!("{}k", v.round() as i64);
    let mut a: Vec<String> = Vec::new();
    match gpu {
        Some(name) => {
            a.extend(["-c:v".into(), name.to_string()]);
            if name.contains("amf") {
                a.extend(["-usage", "transcoding", "-quality", "balanced", "-rc", "vbr_peak"].map(String::from));
            } else if name.contains("nvenc") {
                a.extend(["-preset", "p4", "-rc", "vbr"].map(String::from));
            } else {
                a.extend(["-preset", "faster"].map(String::from));
            }
            a.extend(["-b:v".into(), k(kbps), "-maxrate".into(), k(kbps * 1.5), "-bufsize".into(), k(kbps * 2.0)]);
        }
        None => match target {
            plan::VCodec::Xvid => {
                a.extend(["-c:v", "mpeg4", "-q:v", "3"].map(String::from));
                if ext == "avi" {
                    a.extend(["-vtag", "xvid"].map(String::from));
                }
            }
            plan::VCodec::Vp9 | plan::VCodec::Av1 => {
                a.extend(["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-row-mt", "1", "-crf", "32", "-b:v", "0"].map(String::from));
            }
            _ => a.extend(["-c:v", "libx264", "-preset", "veryfast", "-crf", "21"].map(String::from)),
        },
    }
    a
}

// ---------------------------------------------------------------------------
// Image à un instant donné (aperçu et frise de découpe)

pub async fn frame_at(path: String, time: f64, width: u32) -> Result<String, String> {
    use base64::Engine;
    let b = ffmpeg::bins()?;
    let w = width.clamp(64, 1920);
    let out = ffmpeg::command(&b.ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-ss"])
        .arg(format!("{:.3}", time.max(0.0)))
        .arg("-i")
        .arg(&path)
        .args(["-frames:v", "1", "-an", "-sn", "-vf"])
        .arg(format!("scale={w}:-2"))
        .args(["-q:v", "5", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if out.stdout.is_empty() {
        return Err("Impossible de lire une image à cet instant.".into());
    }
    Ok(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(&out.stdout)))
}
