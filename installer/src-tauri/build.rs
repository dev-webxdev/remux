// Intègre l'installateur Remux (NSIS) dans l'exécutable.
// REMUX_SETUP = chemin de Remux_x.y.z_x64-setup.exe ; REMUX_VERSION = x.y.z (fournis par la publication GitHub)
fn main() {
    println!("cargo:rerun-if-env-changed=REMUX_SETUP");
    println!("cargo:rerun-if-env-changed=REMUX_VERSION");
    let src = std::env::var("REMUX_SETUP").expect("REMUX_SETUP : chemin de l'installateur Remux à intégrer");
    println!("cargo:rerun-if-changed={src}");
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("setup.exe");
    std::fs::copy(&src, &out).expect("copie de l'installateur impossible");
    let version = std::env::var("REMUX_VERSION").unwrap_or_else(|_| "0.0.0".into());
    println!("cargo:rustc-env=REMUX_VERSION={version}");
    tauri_build::build()
}
