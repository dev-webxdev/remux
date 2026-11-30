//! Tests de bout en bout : chaque fichier de REMUX_TEST_MEDIA est converti vers chaque
//! format avec chaque préréglage, puis le résultat est relu par ffprobe.
//! Lancer : REMUX_TEST_MEDIA=<dossier> cargo test -- --nocapture

use crate::ffmpeg;
use crate::plan::{self, Crop, JobOptions, Trim};
use std::path::PathBuf;

fn media_dir() -> Option<PathBuf> {
    std::env::var_os("REMUX_TEST_MEDIA").map(PathBuf::from)
}

fn opts(format: &str, preset: &str, out: &PathBuf) -> JobOptions {
    JobOptions {
        format: format.into(),
        preset: preset.into(),
        limit_mb: 2.0,
        keep_subs: true,
        overwrite: true,
        out_dir: Some(out.to_string_lossy().into_owned()),
        cpu_only: false,
        trim: None,
        crop: None,
    }
}

async fn run(o: &JobOptions, file: &str) -> Result<(String, String), String> {
    let info = ffmpeg::probe(file).await?;
    let enc = ffmpeg::encoders().await;
    let p = plan::build(&info, o, &enc, &|_| false)?;
    let b = ffmpeg::bins()?;
    let out = ffmpeg::std_command(&b.ffmpeg).args(&p.args).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(format!("{:?} -> {}\n{}", p.method, String::from_utf8_lossy(&out.stderr), p.args.join(" ")));
    }
    let res = ffmpeg::probe(&p.out_path).await.map_err(|e| format!("sortie illisible {}: {e}", p.out_path))?;
    if res.duration <= 0.0 && o.format != "gif" {
        return Err(format!("durée nulle pour {}", p.out_path));
    }
    // Contrôle qualité image par image (vidéo réencodée, même taille, sans découpe) : une image abîmée
    // sans message d'erreur (comme avec le mode « tout sur la carte graphique ») fait échouer le test.
    let reencoded = !matches!(p.method, plan::Method::Remux | plan::Method::Audio);
    if let (true, Some(vi), Some(vo)) = (reencoded && o.trim.is_none() && o.crop.is_none(), info.video.as_ref(), res.video.as_ref()) {
        // MKV et WebM seulement : en MP4/AVI/MOV les images peuvent être décalées d'une ou deux, ce qui fausse la comparaison
        if vi.width == vo.width && vi.height == vo.height && matches!(o.format.as_str(), "mkv" | "webm") {
            let min = min_ssim(&b.ffmpeg, file, &p.out_path)?;
            if min < 0.80 {
                return Err(format!("image abîmée dans {} (SSIM {min:.3})", p.out_path));
            }
        }
    }
    Ok((format!("{:?}", p.method), p.label))
}

/// Plus faible ressemblance (SSIM, 1 = identique) entre une image de la source et la même image de la sortie.
fn min_ssim(ffmpeg: &std::path::Path, src: &str, out: &str) -> Result<f64, String> {
    let o = ffmpeg::std_command(ffmpeg)
        .args(["-v", "error", "-i", src, "-i", out, "-lavfi", "[0:v][1:v]ssim=stats_file=-", "-f", "null", "-"])
        .output()
        .map_err(|e| e.to_string())?;
    let txt = String::from_utf8_lossy(&o.stdout);
    let mut min = 1.0f64;
    for l in txt.lines() {
        if let Some(v) = l.split_whitespace().find_map(|w| w.strip_prefix("All:")).and_then(|v| v.parse::<f64>().ok()) {
            min = min.min(v);
        }
    }
    Ok(min)
}

#[tokio::test(flavor = "multi_thread")]
async fn convert_matrix() {
    let Some(dir) = media_dir() else { return };
    let out = dir.join("out");
    std::fs::create_dir_all(&out).unwrap();
    let enc = ffmpeg::encoders().await;
    println!("encodeurs : {enc:?}");
    let mut files: Vec<_> = std::fs::read_dir(&dir).unwrap().flatten().map(|e| e.path()).filter(|p| p.is_file()).collect();
    files.sort();
    let mut failures = Vec::new();
    for f in &files {
        let fs = f.to_string_lossy().into_owned();
        for fmt in ["mp4", "mkv", "avi", "mov", "webm", "gif", "mp3", "wav", "m4a"] {
            for preset in ["all", "small", "max", "share"] {
                if (fmt == "gif" || fmt == "wav") && preset != "all" {
                    continue;
                }
                let o = opts(fmt, preset, &out);
                match run(&o, &fs).await {
                    Ok((m, l)) => println!("OK   {:<18} -> {fmt:<4} {preset:<5} {m:<6} {l}", f.file_name().unwrap().to_string_lossy()),
                    Err(e) => {
                        println!("FAIL {:<18} -> {fmt:<4} {preset:<5} {e}", f.file_name().unwrap().to_string_lossy());
                        failures.push(format!("{fs} {fmt} {preset}"));
                    }
                }
            }
        }
        // Découpe rapide, découpe précise et rognage.
        let mut o = opts("mp4", "all", &out);
        o.trim = Some(Trim { start: 3.0, end: 9.5, precise: false });
        if let Err(e) = run(&o, &fs).await {
            failures.push(format!("{fs} trim rapide: {e}"));
        }
        o.trim = Some(Trim { start: 3.0, end: 9.5, precise: true });
        o.crop = Some(Crop { w: 404, h: 720, x: 300, y: 0 });
        match run(&o, &fs).await {
            Ok((m, l)) => println!("OK   découpe précise + rognage {m} {l}"),
            Err(e) => failures.push(format!("{fs} trim+crop: {e}")),
        }
    }
    assert!(failures.is_empty(), "échecs :\n{}", failures.join("\n"));
}
