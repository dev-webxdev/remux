//! Compteur anonyme d'utilisation (GoatCounter, comme MediaManager) : une fois par jour au plus, l'appli envoie
//! seulement « Remux version X ouvert » et la langue (fr/en). Aucun nom, aucun fichier, aucun identifiant ;
//! désactivable dans Réglages (« Statistiques anonymes »).

use std::path::Path;
use std::time::Duration;

/// Code du site GoatCounter (partagé avec MediaManager ; les chemins de Remux commencent par /remux/).
const GOATCOUNTER: &str = "mediamanager";

/// Jour (UTC) au format AAAA-MM-JJ.
fn today() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    let z = (secs / 86400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

/// Faut-il envoyer le signal aujourd'hui ? (`last` : contenu du fichier « dernier envoi »)
fn due(enabled: bool, last: Option<&str>, today: &str) -> bool {
    enabled && last.map(|l| l.trim() != today).unwrap_or(true)
}

/// Adresse appelée : la version et la langue (« installation » la toute première fois).
fn url(version: &str, first: bool, lang: &str) -> String {
    let lang = if lang == "en" { "en" } else { "fr" };
    let page = format!("/remux/{}/{version}/{lang}", if first { "installation" } else { "app" });
    format!("https://{GOATCOUNTER}.goatcounter.com/count?p={}&t=Remux&b=0", page.replace('/', "%2F"))
}

/// À appeler au démarrage (en arrière-plan) : envoie le signal du jour s'il n'est pas déjà parti.
pub async fn ping(data_dir: &Path, enabled: bool, version: &str, lang: &str) {
    let mark = data_dir.join("compteur-anonyme.txt");
    let last = std::fs::read_to_string(&mark).ok();
    let day = today();
    if !due(enabled, last.as_deref(), &day) {
        return;
    }
    let Ok(client) = reqwest::Client::builder()
        // navigateur générique + nom de l'appli : sinon GoatCounter le prendrait pour un robot et ne le compterait pas
        .user_agent(format!("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Remux/{version}"))
        .timeout(Duration::from_secs(10))
        .build()
    else {
        return;
    };
    if client.get(url(version, last.is_none(), lang)).send().await.is_ok_and(|r| r.status().is_success()) {
        let _ = std::fs::create_dir_all(data_dir);
        let _ = std::fs::write(&mark, &day);
    }
}

#[cfg(test)]
mod usage_tests {
    use super::*;

    #[test]
    fn at_most_once_a_day_and_never_when_disabled() {
        assert!(due(true, None, "2026-11-30"), "premier lancement");
        assert!(due(true, Some("2026-11-29"), "2026-11-30"));
        assert!(!due(true, Some("2026-11-30\n"), "2026-11-30"), "déjà envoyé aujourd'hui");
        assert!(!due(false, None, "2026-11-30"), "désactivé dans Réglages");
    }

    #[test]
    fn only_version_and_language_are_sent() {
        assert_eq!(url("1.0.3", false, "fr"), "https://mediamanager.goatcounter.com/count?p=%2Fremux%2Fapp%2F1.0.3%2Ffr&t=Remux&b=0");
        assert_eq!(url("1.0.3", true, "de"), "https://mediamanager.goatcounter.com/count?p=%2Fremux%2Finstallation%2F1.0.3%2Ffr&t=Remux&b=0");
    }
}
