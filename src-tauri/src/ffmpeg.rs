//! Localisation de FFmpeg, analyse des fichiers (ffprobe) et détection des encodeurs GPU.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;
use tokio::sync::OnceCell;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const VIDEO_EXTS: &[&str] = &[
    "avi", "mp4", "m4v", "mkv", "mov", "webm", "flv", "wmv", "mpg", "mpeg", "ts", "m2ts", "mts",
    "3gp", "ogv", "vob", "divx", "asf", "gif",
];
pub const AUDIO_EXTS: &[&str] = &["mp3", "wav", "m4a", "aac", "flac", "ogg", "opus", "wma"];

pub struct Bins {
    pub ffmpeg: PathBuf,
    pub ffprobe: PathBuf,
}

static BINS: Mutex<Option<&'static Bins>> = Mutex::new(None);

fn find_bin(name: &str) -> Option<PathBuf> {
    let file = format!("{name}.exe");
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("bin").join(&file));
            candidates.push(dir.join(&file));
        }
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            candidates.push(dir.join(&file));
        }
    }
    // Installations winget (Gyan.FFmpeg, BtbN…) non encore présentes dans le PATH.
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let pkgs = PathBuf::from(local).join("Microsoft").join("WinGet").join("Packages");
        if let Ok(entries) = std::fs::read_dir(&pkgs) {
            for e in entries.flatten() {
                let n = e.file_name().to_string_lossy().to_lowercase();
                if !n.contains("ffmpeg") {
                    continue;
                }
                if let Ok(sub) = std::fs::read_dir(e.path()) {
                    for s in sub.flatten() {
                        candidates.push(s.path().join("bin").join(&file));
                    }
                }
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// Chemins de FFmpeg ; recherchés de nouveau tant qu'ils sont introuvables
/// (par exemple juste après une installation depuis l'application).
pub fn bins() -> Result<&'static Bins, String> {
    let mut guard = BINS.lock().unwrap();
    if let Some(b) = *guard {
        return Ok(b);
    }
    let missing = || "FFmpeg est introuvable sur ce PC. Installe-le depuis l'écran Réglages.".to_string();
    let found = Bins {
        ffmpeg: find_bin("ffmpeg").ok_or_else(missing)?,
        ffprobe: find_bin("ffprobe").ok_or_else(missing)?,
    };
    let leaked: &'static Bins = Box::leak(Box::new(found));
    *guard = Some(leaked);
    Ok(leaked)
}

/// Commande sans fenêtre console, tuée si on l'abandonne.
pub fn command(program: &Path) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(program);
    c.stdin(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    c
}

#[allow(dead_code)]
pub fn std_command(program: &Path) -> std::process::Command {
    let mut c = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

// ---------------------------------------------------------------------------
// Analyse

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct VideoInfo {
    pub index: u32,
    pub codec: String,
    pub width: u32,
    pub height: u32,
    pub fps: f64,
    pub pix_fmt: String,
    pub bitrate_kbps: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct AudioInfo {
    pub index: u32,
    pub codec: String,
    pub channels: u32,
    pub sample_rate: u32,
    pub bitrate_kbps: Option<f64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SubInfo {
    pub index: u32,
    pub codec: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MediaInfo {
    pub path: String,
    pub name: String,
    pub size_bytes: u64,
    pub duration: f64,
    pub container: String,
    pub bitrate_kbps: Option<f64>,
    pub video: Option<VideoInfo>,
    pub audio: Option<AudioInfo>,
    pub audio_count: u32,
    pub subtitle_count: u32,
    #[serde(skip)]
    pub subtitles: Vec<SubInfo>,
}

fn num(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

fn rate(v: &Value) -> f64 {
    let s = v.as_str().unwrap_or("0/0");
    let mut it = s.split('/');
    let a: f64 = it.next().and_then(|x| x.parse().ok()).unwrap_or(0.0);
    let b: f64 = it.next().and_then(|x| x.parse().ok()).unwrap_or(1.0);
    if b > 0.0 && a > 0.0 {
        a / b
    } else {
        0.0
    }
}

type CacheKey = (String, u64, Option<SystemTime>);
static CACHE: OnceLock<Mutex<HashMap<CacheKey, MediaInfo>>> = OnceLock::new();

pub async fn probe(path: &str) -> Result<MediaInfo, String> {
    let meta = std::fs::metadata(path).map_err(|_| format!("Fichier introuvable : {path}"))?;
    let key = (path.to_string(), meta.len(), meta.modified().ok());
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(hit) = cache.lock().unwrap().get(&key) {
        return Ok(hit.clone());
    }

    let b = bins()?;
    let out = command(&b.ffprobe)
        .args(["-v", "error", "-print_format", "json", "-show_format", "-show_streams"])
        .arg(path)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|e| format!("Impossible de lancer ffprobe : {e}"))?;
    if !out.status.success() {
        return Err("Ce fichier n'est pas une vidéo lisible ou il est endommagé.".into());
    }
    let j: Value = serde_json::from_slice(&out.stdout).map_err(|e| e.to_string())?;

    let p = Path::new(path);
    let mut info = MediaInfo {
        path: path.to_string(),
        name: p.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default(),
        size_bytes: meta.len(),
        duration: num(&j["format"]["duration"]).unwrap_or(0.0),
        container: p
            .extension()
            .map(|e| e.to_string_lossy().to_uppercase())
            .unwrap_or_default(),
        bitrate_kbps: num(&j["format"]["bit_rate"]).map(|b| b / 1000.0),
        video: None,
        audio: None,
        audio_count: 0,
        subtitle_count: 0,
        subtitles: Vec::new(),
    };

    if let Some(streams) = j["streams"].as_array() {
        for s in streams {
            let idx = s["index"].as_u64().unwrap_or(0) as u32;
            let codec = s["codec_name"].as_str().unwrap_or("").to_string();
            match s["codec_type"].as_str() {
                Some("video") => {
                    if s["disposition"]["attached_pic"].as_i64() == Some(1) || info.video.is_some() {
                        continue;
                    }
                    let mut fps = rate(&s["avg_frame_rate"]);
                    if fps <= 0.0 || fps > 240.0 {
                        fps = rate(&s["r_frame_rate"]);
                    }
                    if fps <= 0.0 || fps > 240.0 {
                        fps = 25.0;
                    }
                    info.video = Some(VideoInfo {
                        index: idx,
                        codec,
                        width: s["width"].as_u64().unwrap_or(0) as u32,
                        height: s["height"].as_u64().unwrap_or(0) as u32,
                        fps,
                        pix_fmt: s["pix_fmt"].as_str().unwrap_or("").to_string(),
                        bitrate_kbps: num(&s["bit_rate"]).map(|b| b / 1000.0),
                    });
                    if info.duration <= 0.0 {
                        info.duration = num(&s["duration"]).unwrap_or(0.0);
                    }
                }
                Some("audio") => {
                    info.audio_count += 1;
                    if info.audio.is_none() {
                        info.audio = Some(AudioInfo {
                            index: idx,
                            codec,
                            channels: s["channels"].as_u64().unwrap_or(2) as u32,
                            sample_rate: num(&s["sample_rate"]).unwrap_or(48000.0) as u32,
                            bitrate_kbps: num(&s["bit_rate"]).map(|b| b / 1000.0),
                        });
                    }
                }
                Some("subtitle") => {
                    info.subtitle_count += 1;
                    info.subtitles.push(SubInfo { index: idx, codec });
                }
                _ => {}
            }
        }
    }

    // Débit vidéo estimé si le conteneur ne le donne pas (MKV, WebM…).
    if let Some(v) = info.video.as_mut() {
        if v.bitrate_kbps.is_none() {
            let total = info.bitrate_kbps.or_else(|| {
                (info.duration > 0.0).then(|| info.size_bytes as f64 * 8.0 / 1000.0 / info.duration)
            });
            let audio = info.audio.as_ref().and_then(|a| a.bitrate_kbps).unwrap_or(160.0);
            v.bitrate_kbps = total.map(|t| (t - audio).max(t * 0.5));
        }
    }

    cache.lock().unwrap().insert(key, info.clone());
    Ok(info)
}

// ---------------------------------------------------------------------------
// Encodeurs matériels

#[derive(Serialize, Clone, Debug, Default)]
pub struct Encoders {
    pub h264: Option<String>,
    pub hevc: Option<String>,
    pub av1: Option<String>,
    /// Encodeur AAC de Windows (Media Foundation) : environ 2× plus rapide que celui de FFmpeg.
    #[serde(default)]
    pub aac_mf: bool,
}

impl Encoders {
    /// Encodeur AAC à utiliser : celui de Windows s'il marche, sinon celui de FFmpeg.
    pub fn aac(&self) -> &'static str {
        if self.aac_mf { "aac_mf" } else { "aac" }
    }
}

static ENCODERS: OnceCell<Encoders> = OnceCell::const_new();

async fn encoder_works(ffmpeg: &Path, name: &str) -> bool {
    let fut = command(ffmpeg)
        .args([
            "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
            "color=c=black:s=640x360:r=30:d=0.2", "-frames:v", "3", "-pix_fmt", "yuv420p", "-c:v",
        ])
        .arg(name)
        .args(["-f", "null", "-"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(8), fut).await,
        Ok(Ok(s)) if s.success()
    )
}

async fn audio_encoder_works(ffmpeg: &Path, name: &str) -> bool {
    // 5.1 à 384 kb/s : le cas le plus exigeant qu'on lui demande (film avec son multicanal)
    let fut = command(ffmpeg)
        .args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=5.1", "-t", "0.3", "-c:a"])
        .arg(name)
        .args(["-b:a", "384k", "-f", "null", "-"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    matches!(
        tokio::time::timeout(std::time::Duration::from_secs(8), fut).await,
        Ok(Ok(s)) if s.success()
    )
}

/// Teste réellement chaque encodeur (FFmpeg liste tous ceux qu'il connaît,
/// même sans la carte graphique correspondante).
pub async fn encoders() -> Encoders {
    let Ok(b) = bins() else { return Encoders::default() };
    ENCODERS
        .get_or_init(|| async {
            let vendors = ["nvenc", "qsv", "amf"];
            let pick = |codec: &'static str| {
                let ffmpeg = b.ffmpeg.clone();
                async move {
                    for v in vendors {
                        let name = format!("{codec}_{v}");
                        if encoder_works(&ffmpeg, &name).await {
                            return Some(name);
                        }
                    }
                    None
                }
            };
            let (h264, hevc, av1, aac_mf) = tokio::join!(pick("h264"), pick("hevc"), pick("av1"), audio_encoder_works(&b.ffmpeg, "aac_mf"));
            Encoders { h264, hevc, av1, aac_mf }
        })
        .await
        .clone()
}

pub async fn version() -> String {
    let Ok(b) = bins() else { return String::new() };
    let Ok(out) = command(&b.ffmpeg).arg("-version").stdout(Stdio::piped()).output().await else {
        return String::new();
    };
    let s = String::from_utf8_lossy(&out.stdout);
    s.lines()
        .next()
        .and_then(|l| l.strip_prefix("ffmpeg version "))
        .and_then(|l| l.split_whitespace().next())
        .unwrap_or("")
        .to_string()
}

/// Nom commercial de la carte graphique (registre Windows).
pub fn gpu_name(enc: &Encoders) -> String {
    let vendor = enc.h264.as_deref().or(enc.hevc.as_deref()).unwrap_or("");
    let want = if vendor.contains("nvenc") {
        "nvidia"
    } else if vendor.contains("amf") {
        "amd"
    } else if vendor.contains("qsv") {
        "intel"
    } else {
        ""
    };
    #[cfg(windows)]
    {
        use winreg::enums::HKEY_LOCAL_MACHINE;
        use winreg::RegKey;
        let class = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
        if let Ok(k) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(class) {
            let mut names: Vec<String> = k
                .enum_keys()
                .flatten()
                .filter_map(|s| k.open_subkey(s).ok())
                .filter_map(|s| s.get_value::<String, _>("DriverDesc").ok())
                .collect();
            names.sort();
            if let Some(n) = names
                .iter()
                .find(|n| !want.is_empty() && n.to_lowercase().contains(want))
                .or(names.first())
            {
                return n.clone();
            }
        }
    }
    match want {
        "nvidia" => "NVIDIA".into(),
        "amd" => "AMD".into(),
        "intel" => "Intel".into(),
        _ => String::new(),
    }
}

pub fn vendor_label(encoder: &str) -> &'static str {
    if encoder.contains("nvenc") {
        "NVENC"
    } else if encoder.contains("qsv") {
        "Quick Sync"
    } else if encoder.contains("amf") {
        "AMF"
    } else {
        "GPU"
    }
}
