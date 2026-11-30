//! Sous-menu « Remux » dans le clic droit de l'Explorateur (HKCU, sans droits administrateur).

const EXTS: &[&str] = &[
    ".avi", ".mp4", ".m4v", ".mkv", ".mov", ".webm", ".flv", ".wmv", ".mpg", ".mpeg", ".ts", ".3gp",
];

const ENTRIES: &[(&str, &str, &str)] = &[
    ("01mp4", "Convertir en MP4", "--to mp4"),
    ("02mkv", "Convertir en MKV", "--to mkv"),
    ("03avi", "Convertir en AVI", "--to avi"),
    ("04mp3", "Extraire le son (MP3)", "--to mp3"),
    ("05discord", "Réduire pour Discord (25 Mo)", "--to mp4 --preset share"),
    ("06open", "Ouvrir dans Remux", "--open"),
];

#[cfg(windows)]
fn base(ext: &str) -> String {
    format!(r"Software\Classes\SystemFileAssociations\{ext}\shell\Remux")
}

#[cfg(windows)]
pub fn is_enabled() -> bool {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    RegKey::predef(HKEY_CURRENT_USER).open_subkey(base(".mp4")).is_ok()
}

#[cfg(windows)]
pub fn set_enabled(enabled: bool) -> Result<(), String> {
    use winreg::{enums::HKEY_CURRENT_USER, RegKey};
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for ext in EXTS {
        let _ = hkcu.delete_subkey_all(base(ext));
    }
    if !enabled {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let exe = exe.to_string_lossy();
    for ext in EXTS {
        let (root, _) = hkcu.create_subkey(base(ext)).map_err(|e| e.to_string())?;
        root.set_value("MUIVerb", &"Remux").map_err(|e| e.to_string())?;
        root.set_value("Icon", &format!("\"{exe}\",0")).map_err(|e| e.to_string())?;
        root.set_value("SubCommands", &"").map_err(|e| e.to_string())?;
        for (key, label, args) in ENTRIES {
            let (item, _) = root.create_subkey(format!(r"shell\{key}")).map_err(|e| e.to_string())?;
            item.set_value("MUIVerb", label).map_err(|e| e.to_string())?;
            let (cmd, _) = item.create_subkey("command").map_err(|e| e.to_string())?;
            cmd.set_value("", &format!("\"{exe}\" {args} \"%1\"")).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn is_enabled() -> bool {
    false
}

#[cfg(not(windows))]
pub fn set_enabled(_: bool) -> Result<(), String> {
    Err("Disponible uniquement sous Windows.".into())
}
