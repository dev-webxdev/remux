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
    Ok((format!("{:?}", p.method), p.label))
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
