//! Choix de la méthode la plus rapide (remux, audio seul, GPU, processeur)
//! et construction de la ligne de commande FFmpeg.

use crate::ffmpeg::{vendor_label, Encoders, MediaInfo};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Trim {
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub precise: bool,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct Crop {
    pub w: u32,
    pub h: u32,
    pub x: u32,
    pub y: u32,
}

fn def_preset() -> String {
    "all".into()
}
fn def_limit() -> f64 {
    25.0
}
fn yes() -> bool {
    true
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct JobOptions {
    pub format: String,
    #[serde(default = "def_preset")]
    pub preset: String,
    #[serde(default = "def_limit")]
    pub limit_mb: f64,
    #[serde(default = "yes")]
    pub keep_subs: bool,
    #[serde(default)]
    pub overwrite: bool,
    #[serde(default)]
    pub out_dir: Option<String>,
    #[serde(default)]
    pub cpu_only: bool,
    #[serde(default)]
    pub trim: Option<Trim>,
    #[serde(default)]
    pub crop: Option<Crop>,
}

#[derive(Serialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Remux,
    Audio,
    Gpu,
    Cpu,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub method: Method,
    pub label: String,
    pub out_path: String,
    pub est_seconds: f64,
    pub est_bytes: f64,
    #[serde(skip)]
    pub args: Vec<String>,
    #[serde(skip)]
    pub out_duration: f64,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum VCodec {
    H264,
    Hevc,
    Av1,
    Vp9,
    Xvid,
}

impl VCodec {
    fn label(self) -> &'static str {
        match self {
            VCodec::H264 => "H.264",
            VCodec::Hevc => "H.265",
            VCodec::Av1 => "AV1",
            VCodec::Vp9 => "VP9",
            VCodec::Xvid => "MPEG-4 (Xvid)",
        }
    }
    fn gpu<'a>(self, enc: &'a Encoders) -> Option<&'a str> {
        match self {
            VCodec::H264 => enc.h264.as_deref(),
            VCodec::Hevc => enc.hevc.as_deref(),
            VCodec::Av1 => enc.av1.as_deref(),
            _ => None,
        }
    }
}

const TEXT_SUBS: &[&str] = &["subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"];

fn s<T: ToString>(v: T) -> String {
    v.to_string()
}

fn kb(v: f64) -> String {
    format!("{}k", v.round().max(1.0) as i64)
}

/// Débit vidéo cible (kb/s), ramené à la définition et à la cadence du fichier.
pub fn target_kbps(w: u32, h: u32, fps: f64, codec: VCodec, preset: &str) -> f64 {
    let base = match preset {
        "max" => 16000.0,
        "small" => 4500.0,
        _ => 8000.0,
    };
    let px = (w.max(16) as f64 * h.max(16) as f64 * fps.clamp(10.0, 120.0)) / (1920.0 * 1080.0 * 30.0);
    let mut k = base * px.powf(0.75);
    k *= match codec {
        VCodec::Hevc | VCodec::Av1 => 0.6,
        VCodec::Vp9 => 0.65,
        VCodec::Xvid => 1.3,
        VCodec::H264 => 1.0,
    };
    k.clamp(300.0, 80000.0)
}

/// Arguments d'encodage vidéo + vitesse attendue (× temps réel à 1080p30).
fn video_encoder(codec: VCodec, gpu: Option<&str>, kbps: f64, strict: bool, preset: &str, fmt: &str) -> (Vec<String>, f64) {
    let max = preset == "max";
    let maxrate = if strict { kbps } else { kbps * 1.5 };
    let bufsize = if strict { kbps } else { kbps * 2.0 };
    let mut a: Vec<String> = Vec::new();
    let speed;
    if let Some(name) = gpu {
        a.extend(["-c:v".into(), name.into()]);
        if name.contains("nvenc") {
            a.extend([s("-preset"), s(if max { "p6" } else { "p4" }), s("-rc"), s("vbr")]);
            speed = 12.0;
        } else if name.contains("qsv") {
            a.extend([s("-preset"), s(if max { "slower" } else { "faster" })]);
            speed = 9.0;
        } else {
            a.extend([
                s("-usage"), s("transcoding"),
                s("-quality"), s(if max { "quality" } else { "balanced" }),
                s("-rc"), s("vbr_peak"),
            ]);
            speed = 7.0;
        }
        a.extend([s("-b:v"), kb(kbps), s("-maxrate"), kb(maxrate), s("-bufsize"), kb(bufsize)]);
    } else {
        match codec {
            VCodec::H264 => {
                a.extend([s("-c:v"), s("libx264"), s("-preset"), s(if max { "medium" } else { "veryfast" })]);
                if strict {
                    a.extend([s("-b:v"), kb(kbps), s("-maxrate"), kb(maxrate), s("-bufsize"), kb(bufsize)]);
                } else {
                    a.extend([s("-crf"), s(if max { "17" } else { "21" })]);
                }
                speed = if max { 1.2 } else { 3.5 };
            }
            VCodec::Hevc => {
                a.extend([s("-c:v"), s("libx265"), s("-preset"), s("fast"), s("-x265-params"), s("log-level=error")]);
                if strict {
                    a.extend([s("-b:v"), kb(kbps), s("-maxrate"), kb(maxrate), s("-bufsize"), kb(bufsize)]);
                } else {
                    a.extend([s("-crf"), s(if max { "20" } else { "26" })]);
                }
                speed = 1.0;
            }
            VCodec::Vp9 | VCodec::Av1 => {
                a.extend([
                    s("-c:v"), s("libvpx-vp9"), s("-deadline"), s("realtime"),
                    s("-cpu-used"), s("8"), s("-row-mt"), s("1"),
                ]);
                if strict {
                    a.extend([s("-b:v"), kb(kbps), s("-maxrate"), kb(maxrate), s("-bufsize"), kb(bufsize)]);
                } else {
                    a.extend([s("-crf"), s(if max { "24" } else { "32" }), s("-b:v"), s("0")]);
                }
                speed = 2.0;
            }
            VCodec::Xvid => {
                a.extend([s("-c:v"), s("mpeg4")]);
                if fmt == "avi" {
                    a.extend([s("-vtag"), s("xvid")]);
                }
                if strict {
                    a.extend([s("-b:v"), kb(kbps), s("-maxrate"), kb(maxrate), s("-bufsize"), kb(bufsize)]);
                } else {
                    a.extend([s("-q:v"), s(match preset { "max" => "2", "small" => "6", _ => "3" })]);
                }
                speed = 10.0;
            }
        }
    }
    if matches!(codec, VCodec::Hevc) && matches!(fmt, "mp4" | "m4v" | "mov") {
        a.extend([s("-tag:v"), s("hvc1")]);
    }
    if !matches!(codec, VCodec::Vp9 | VCodec::Av1) || gpu.is_some() {
        a.extend([s("-pix_fmt"), s("yuv420p")]);
    }
    (a, speed)
}

/// Choisit un chemin de sortie libre.
/// Dispositions de son acceptées par Opus (le 5.1 « side » est converti en 5.1, sans perte de voies).
pub const OPUS_LAYOUTS: &str = "aformat=channel_layouts=7.1|6.1|5.1|5.0|quad|3.0|stereo|mono";

pub fn output_path(input: &Path, ext: &str, o: &JobOptions, suffix: &str, taken: &dyn Fn(&Path) -> bool) -> PathBuf {
    let dir = o
        .out_dir
        .as_deref()
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .or_else(|| input.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    let stem = format!(
        "{}{}",
        input.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "video".into()),
        suffix
    );
    let same_as_input = |p: &Path| p.to_string_lossy().eq_ignore_ascii_case(&input.to_string_lossy());
    let first = dir.join(format!("{stem}.{ext}"));
    if !same_as_input(&first) && !taken(&first) && (o.overwrite || !first.exists()) {
        return first;
    }
    for i in 2..10_000 {
        let p = dir.join(format!("{stem} ({i}).{ext}"));
        if !same_as_input(&p) && !taken(&p) && (o.overwrite || !p.exists()) {
            return p;
        }
    }
    first
}

fn allowed_video(fmt: &str, preset: &str) -> &'static [&'static str] {
    match (fmt, preset) {
        (_, "small") => match fmt {
            "webm" => &["vp9", "av1"],
            "avi" => &[],
            _ => &["hevc", "av1"],
        },
        ("mp4" | "m4v", "max") => &["h264", "hevc", "av1", "mpeg4", "vp9"],
        ("mp4" | "m4v", _) => &["h264", "hevc"],
        ("mov", "max") => &["h264", "hevc", "prores", "mjpeg", "mpeg4"],
        ("mov", _) => &["h264", "hevc"],
        ("mkv", _) => &["*"],
        ("avi", _) => &["mpeg4", "h264", "mjpeg", "msmpeg4v3", "msmpeg4v2", "mpeg2video"],
        ("webm", _) => &["vp8", "vp9", "av1"],
        _ => &[],
    }
}

fn allowed_audio(fmt: &str, preset: &str) -> &'static [&'static str] {
    match (fmt, preset) {
        ("mp4" | "m4v", "max") => &["aac", "mp3", "ac3", "eac3", "opus", "flac", "alac"],
        ("mp4" | "m4v", _) => &["aac", "mp3"],
        ("mov", _) => &["aac", "mp3", "pcm_s16le", "pcm_s24le", "alac"],
        ("mkv", _) => &["*"],
        ("avi", _) => &["mp3", "ac3", "pcm_s16le", "mp2"],
        ("webm", _) => &["opus", "vorbis"],
        _ => &[],
    }
}

fn ok(list: &[&str], codec: &str) -> bool {
    list.contains(&"*") || list.contains(&codec)
}

pub fn build(info: &MediaInfo, o: &JobOptions, enc: &Encoders, taken: &dyn Fn(&Path) -> bool) -> Result<Plan, String> {
    let fmt = o.format.to_lowercase();
    let preset = o.preset.as_str();
    let input = Path::new(&info.path);

    // Plage de temps.
    let full = info.duration.max(0.0);
    let (start, dur) = match &o.trim {
        Some(t) if t.end > t.start => {
            let st = t.start.clamp(0.0, full.max(t.start));
            let en = if full > 0.0 { t.end.min(full) } else { t.end };
            (st, (en - st).max(0.04))
        }
        _ => (0.0, full),
    };
    let trimmed = start > 0.0 || (full > 0.0 && dur < full - 0.05);
    let frac = if full > 0.0 { (dur / full).clamp(0.0, 1.0) } else { 1.0 };
    let src_bytes = info.size_bytes as f64 * frac;
    let remux_secs = src_bytes / 600e6 + 0.3;

    let ext = if fmt == "m4a" { "m4a".to_string() } else { fmt.clone() };
    let out = output_path(input, &ext, o, if trimmed { "_extrait" } else { "" }, taken);
    let out_s = out.to_string_lossy().into_owned();

    let mut args: Vec<String> = vec![
        s("-hide_banner"), s("-nostdin"), s("-y"), s("-loglevel"), s("error"),
        s("-progress"), s("pipe:1"), s("-nostats"),
    ];

    // hw : 0 = lecture par le processeur, 1 = carte graphique (automatique),
    // 2 = tout sur la carte graphique, sans copie en mémoire (D3D11 → AMF/NVENC, seulement sans filtre)
    let input_args = |args: &mut Vec<String>, hw: u8| {
        match hw {
            2 => args.extend([s("-hwaccel"), s("d3d11va"), s("-hwaccel_output_format"), s("d3d11")]),
            1 => args.extend([s("-hwaccel"), s("auto")]),
            _ => {}
        }
        if start > 0.0 {
            args.extend([s("-ss"), format!("{start:.3}")]);
        }
        args.extend([s("-i"), info.path.clone()]);
        if trimmed {
            args.extend([s("-t"), format!("{dur:.3}")]);
        }
    };

    // ----- Formats audio -----
    if matches!(fmt.as_str(), "mp3" | "wav" | "m4a" | "flac") {
        let a = info.audio.as_ref().ok_or("Ce fichier ne contient pas de son.")?;
        input_args(&mut args, 0);
        args.extend([s("-map"), format!("0:{}", a.index), s("-vn"), s("-sn"), s("-dn"), s("-map_metadata"), s("0")]);
        let copy = match fmt.as_str() {
            "mp3" => a.codec == "mp3",
            "m4a" => a.codec == "aac",
            "flac" => a.codec == "flac",
            _ => false,
        } && preset != "small";
        let (label, kbps): (String, f64) = if copy {
            args.extend([s("-c:a"), s("copy")]);
            ("Son copié, sans perte".into(), a.bitrate_kbps.unwrap_or(192.0))
        } else {
            match fmt.as_str() {
                "mp3" => {
                    let q = match preset { "max" => "0", "small" => "6", _ => "2" };
                    args.extend([s("-c:a"), s("libmp3lame"), s("-q:a"), s(q)]);
                    ("MP3 · qualité variable".into(), match preset { "max" => 245.0, "small" => 115.0, _ => 190.0 })
                }
                "m4a" => {
                    let b = match preset { "max" => 256.0, "small" => 128.0, _ => 192.0 };
                    args.extend([s("-c:a"), s(enc.aac()), s("-b:a"), kb(b)]);
                    (format!("AAC · {} kb/s", b as i64), b)
                }
                "flac" => {
                    args.extend([s("-c:a"), s("flac")]);
                    ("FLAC, sans perte".into(), 900.0)
                }
                _ => {
                    args.extend([s("-c:a"), s("pcm_s16le")]);
                    ("WAV non compressé".into(), a.sample_rate as f64 * a.channels.max(1) as f64 * 16.0 / 1000.0)
                }
            }
        };
        args.push(out_s.clone());
        return Ok(Plan {
            method: if copy { Method::Remux } else { Method::Audio },
            label,
            out_path: out_s,
            est_seconds: if copy { remux_secs } else { dur / 150.0 + remux_secs },
            est_bytes: kbps * 1000.0 / 8.0 * dur,
            args,
            out_duration: dur,
        });
    }

    // ----- GIF -----
    if fmt == "gif" {
        let v = info.video.as_ref().ok_or("Ce fichier ne contient pas d'image.")?;
        let (w, fps) = match preset { "max" => (720, 20), "small" => (360, 10), "share" => (360, 12), _ => (480, 15) };
        let w = w.min(v.width.max(2));
        input_args(&mut args, 0);
        let mut vf = format!("[0:{}]", v.index);
        if let Some(c) = &o.crop {
            vf.push_str(&format!("crop={}:{}:{}:{},", c.w & !1, c.h & !1, c.x, c.y));
        }
        vf.push_str(&format!(
            "fps={fps},scale={w}:-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5"
        ));
        args.extend([s("-an"), s("-sn"), s("-filter_complex"), vf, s("-loop"), s("0")]);
        args.push(out_s.clone());
        let h = (w as f64 * v.height as f64 / v.width.max(1) as f64).round();
        return Ok(Plan {
            method: Method::Cpu,
            label: format!("GIF animé · {w} px"),
            out_path: out_s,
            est_seconds: dur / 6.0 + 0.5,
            est_bytes: w as f64 * h * fps as f64 * dur * 0.12,
            args,
            out_duration: dur,
        });
    }

    if !matches!(fmt.as_str(), "mp4" | "m4v" | "mkv" | "mov" | "avi" | "webm") {
        return Err(format!("Format de sortie inconnu : {fmt}"));
    }

    let v = info.video.as_ref();
    let a = info.audio.as_ref();
    if v.is_none() && a.is_none() {
        return Err("Ce fichier ne contient ni image ni son.".into());
    }

    let share = preset == "share";
    let rule_preset = if share { "all" } else { preset };
    let needs_filter = o.crop.is_some() || (trimmed && o.trim.as_ref().map(|t| t.precise).unwrap_or(false));

    // Partage : débit qui tient sous la limite.
    let limit_bytes = o.limit_mb.max(1.0) * 1_000_000.0;
    let audio_share_kbps = if a.is_some() { 96.0 } else { 0.0 };
    let share_video_kbps = if dur > 0.0 { limit_bytes * 8.0 * 0.94 / 1000.0 / dur - audio_share_kbps } else { 1000.0 };
    if share && v.is_some() && src_bytes > limit_bytes * 0.97 && share_video_kbps < 120.0 {
        return Err(format!(
            "Vidéo trop longue pour tenir sous {} Mo. Coupe-la ou choisis une limite plus grande.",
            o.limit_mb as i64
        ));
    }

    let video_copy = match v {
        None => true,
        Some(v) => {
            !needs_filter
                && ok(allowed_video(&fmt, rule_preset), &v.codec)
                && (!share || src_bytes <= limit_bytes * 0.97)
        }
    };
    let audio_copy = match a {
        None => true,
        Some(a) => ok(allowed_audio(&fmt, rule_preset), &a.codec) && (!share || video_copy),
    };

    // Codec vidéo cible.
    let target = match fmt.as_str() {
        "avi" => VCodec::Xvid,
        "webm" => {
            if !o.cpu_only && enc.av1.is_some() { VCodec::Av1 } else { VCodec::Vp9 }
        }
        _ => if preset == "small" { VCodec::Hevc } else { VCodec::H264 },
    };
    let gpu = if o.cpu_only { None } else { target.gpu(enc) };

    let mut method = if video_copy { if audio_copy { Method::Remux } else { Method::Audio } } else if gpu.is_some() { Method::Gpu } else { Method::Cpu };

    // Lecture par la carte graphique, images recopiées en mémoire avant l'encodeur (mode 1).
    // Le mode « tout sur la carte » (2, -hwaccel_output_format d3d11) est désactivé : avec FFmpeg 8.0.1,
    // la réserve d'images du décodeur s'épuise sur les longs films H.264 et des images sont perdues
    // SANS erreur (blocs dans l'image). Ne pas le réactiver sans le test de qualité image par image.
    let hw = if method != Method::Gpu || o.crop.is_some() { 0 } else { 1 };
    let _ = share;
    input_args(&mut args, hw);
    args.extend([s("-map_metadata"), s("0")]);

    // Vidéo
    let mut est_speed = 0.0;
    let mut video_kbps = 0.0;
    let mut vlabel = String::new();
    if let Some(v) = v {
        args.extend([s("-map"), format!("0:{}", v.index)]);
        if video_copy {
            args.extend([s("-c:v"), s("copy")]);
            if v.codec == "hevc" && matches!(fmt.as_str(), "mp4" | "m4v" | "mov") {
                args.extend([s("-tag:v"), s("hvc1")]);
            }
            if v.codec == "h264" && fmt == "avi" {
                args.extend([s("-bsf:v"), s("h264_mp4toannexb")]);
            }
            if v.codec == "mpeg4" && fmt != "avi" {
                args.extend([s("-bsf:v"), s("mpeg4_unpack_bframes")]);
            }
            video_kbps = v.bitrate_kbps.unwrap_or(0.0);
        } else {
            let (mut w, mut h) = (v.width, v.height);
            let mut filters: Vec<String> = Vec::new();
            if let Some(c) = &o.crop {
                let cw = c.w.min(v.width) & !1;
                let ch = c.h.min(v.height) & !1;
                filters.push(format!("crop={cw}:{ch}:{}:{}", c.x.min(v.width - cw), c.y.min(v.height - ch)));
                w = cw;
                h = ch;
            }
            let mut kbps = target_kbps(w, h, v.fps, target, preset);
            if share {
                kbps = share_video_kbps.max(120.0);
                let max_h = if kbps < 450.0 { 360 } else if kbps < 1000.0 { 480 } else if kbps < 2500.0 { 720 } else { 1080 };
                if h > max_h {
                    filters.push(format!("scale=-2:{max_h}"));
                    w = (w as f64 * max_h as f64 / h as f64) as u32;
                    h = max_h;
                }
            } else if preset != "max" {
                if let Some(src) = v.bitrate_kbps {
                    let factor = if matches!(target, VCodec::Hevc | VCodec::Av1) { 0.6 } else { 1.05 };
                    kbps = kbps.min((src * factor).max(300.0));
                }
            }
            if !filters.is_empty() {
                args.extend([s("-vf"), filters.join(",")]);
            }
            let (enc_args, speed) = video_encoder(target, gpu, kbps, share, preset, &fmt);
            // images restées sur la carte graphique : déjà au bon format, pas de conversion de couleurs
            let enc_args: Vec<String> = if hw == 2 {
                let mut e = enc_args;
                if let Some(i) = e.iter().position(|a| a == "-pix_fmt") {
                    e.drain(i..i + 2);
                }
                e
            } else {
                enc_args
            };
            args.extend(enc_args);
            let px = (w as f64 * h as f64 * v.fps.clamp(10.0, 120.0)) / (1920.0 * 1080.0 * 30.0);
            est_speed = (speed / px.max(0.05)).min(80.0);
            video_kbps = kbps;
            vlabel = match gpu {
                Some(g) => format!("{} GPU ({})", target.label(), vendor_label(g)),
                None => format!("{} processeur", target.label()),
            };
        }
    } else {
        args.push(s("-vn"));
    }

    // Audio
    let mut audio_kbps = 0.0;
    let mut alabel = "sans son";
    if let Some(a) = a {
        if fmt == "mkv" {
            args.extend([s("-map"), s("0:a?")]);
        } else {
            args.extend([s("-map"), format!("0:{}", a.index)]);
        }
        if audio_copy {
            args.extend([s("-c:a"), s("copy")]);
            audio_kbps = a.bitrate_kbps.unwrap_or(192.0);
            alabel = "son copié";
        } else {
            let b = if share { 96.0 } else { match preset { "max" => 256.0, "small" => 128.0, _ => 192.0 } };
            match fmt.as_str() {
                "avi" => {
                    args.extend([s("-c:a"), s("libmp3lame"), s("-b:a"), kb(b)]);
                    alabel = "MP3";
                }
                "webm" => {
                    args.extend([s("-c:a"), s("libopus"), s("-b:a"), kb(b.min(160.0))]);
                    // Opus n'accepte que les dispositions standard : le 5.1 « side » des Blu-ray devient du 5.1 normal
                    if !(share || a.channels > 6) {
                        args.extend([s("-af"), s(OPUS_LAYOUTS)]);
                    }
                    alabel = "Opus";
                }
                _ => {
                    args.extend([s("-c:a"), s(enc.aac()), s("-b:a"), kb(b)]);
                    alabel = "AAC";
                }
            }
            if share || a.channels > 6 {
                args.extend([s("-ac"), s("2")]);
            }
            audio_kbps = b;
        }
    }

    // Sous-titres
    if o.keep_subs && !info.subtitles.is_empty() {
        match fmt.as_str() {
            "mkv" => {
                args.extend([s("-map"), s("0:s?"), s("-c:s"), s("copy"), s("-map"), s("0:t?")]);
            }
            "mp4" | "m4v" | "mov" => {
                let text: Vec<_> = info.subtitles.iter().filter(|t| TEXT_SUBS.contains(&t.codec.as_str())).collect();
                for t in &text {
                    args.extend([s("-map"), format!("0:{}", t.index)]);
                }
                if !text.is_empty() {
                    args.extend([s("-c:s"), s("mov_text")]);
                }
            }
            _ => {}
        }
    }

    if trimmed && video_copy {
        args.extend([s("-avoid_negative_ts"), s("make_zero")]);
    }
    if share && matches!(fmt.as_str(), "mp4" | "m4v" | "mov") {
        args.extend([s("-movflags"), s("+faststart")]);
    }
    if fmt == "m4v" {
        args.extend([s("-f"), s("mp4")]);
    }
    args.push(out_s.clone());

    if v.is_none() && !audio_copy {
        method = Method::Audio;
    }

    let (label, est_seconds, est_bytes) = match method {
        Method::Remux => ("Flux copiés, sans perte".to_string(), remux_secs, src_bytes),
        Method::Audio => (
            format!("Vidéo copiée · son → {alabel}"),
            remux_secs + dur / 150.0,
            (video_kbps + audio_kbps) * 1000.0 / 8.0 * dur,
        ),
        _ => (
            format!("{vlabel} · {alabel}"),
            if est_speed > 0.0 { dur / est_speed + 1.0 } else { dur },
            (video_kbps + audio_kbps) * 1000.0 / 8.0 * dur,
        ),
    };

    Ok(Plan {
        method,
        label,
        out_path: out_s,
        est_seconds,
        est_bytes: if est_bytes > 0.0 { est_bytes } else { src_bytes },
        args,
        out_duration: dur,
    })
}
