//! Notifications to paired phones, sent straight to Apple.
//!
//! Needs an APNs key from the developer account: put `AuthKey_<key id>.p8` in
//! the app's data folder. Without one nothing is sent. The phone says the rest
//! (its token, app id and team) when it signs up, over the client API.

use crate::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use ring::signature::{EcdsaKeyPair, ECDSA_P256_SHA256_FIXED_SIGNING};
use serde_json::{json, Value};

/// How long the Mac has to be untouched for "away"
const AWAY_SECS: f64 = 120.0;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum When {
    Away,
    Always,
}

/// What a phone signed up with; `paired_devices.push`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Target {
    token: String,
    /// The app's bundle id
    topic: String,
    team: String,
    /// Development builds have tokens for Apple's test service
    #[serde(default)]
    sandbox: bool,
    when: When,
}

pub fn migrate(conn: &rusqlite::Connection) {
    let _ = conn.execute("ALTER TABLE paired_devices ADD COLUMN push TEXT", []);
}

pub fn configured() -> bool {
    key_file().is_some()
}

/// Sign a device up, or off with `when: "off"`.
pub fn register(device: &str, m: &Value) -> Result<(), String> {
    let target = if m["when"] == "off" {
        None
    } else {
        let t: Target = serde_json::from_value(m.clone()).map_err(|e| e.to_string())?;
        // These go into a web address and headers
        let plain = |s: &str, extra: &str| !s.is_empty() && s.len() <= 200 && s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c));
        if !plain(&t.token, "") || !plain(&t.topic, ".-") || !plain(&t.team, "") {
            return Err("Not a valid registration".into());
        }
        Some(serde_json::to_string(&t).map_err(|e| e.to_string())?)
    };
    let conn = DB_CONNECTION.lock();
    if let Some(token) = m["token"].as_str().filter(|_| target.is_some()) {
        // Paired again: the old entry would notify the same phone twice
        conn.execute("UPDATE paired_devices SET push = NULL WHERE json_extract(push, '$.token') = ?1", params![token])
            .map_err(|e| e.to_string())?;
    }
    conn.execute("UPDATE paired_devices SET push = ?1 WHERE token = ?2", params![target, device])
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Tell the phones that aren't looking (`connected` are).
pub fn turn_ended(session: &SessionData, text: &str, error: bool, connected: Vec<String>) {
    let Some(key) = key_file() else { return };
    let targets: Vec<(String, Target)> = {
        let conn = DB_CONNECTION.lock();
        let Ok(mut stmt) = conn.prepare("SELECT token, push FROM paired_devices WHERE push IS NOT NULL") else { return };
        let Ok(rows) = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))) else { return };
        rows.flatten().filter_map(|(d, p)| Some((d, serde_json::from_str(&p).ok()?))).collect()
    };
    let idle = idle_secs();
    let body = if text.is_empty() { if error { "Stopped with an error" } else { "Done" } } else { text };
    let payload = json!({
        "aps": { "alert": { "title": session.name, "body": body }, "sound": "default", "thread-id": session.id },
        "session": session.id,
    });
    for (device, target) in targets {
        if connected.contains(&device) || !wanted(&target.when, idle) {
            continue;
        }
        let (key, payload, id) = (key.clone(), payload.clone(), session.id.clone());
        tauri::async_runtime::spawn(async move {
            match send(&key, &target, &id, &payload).await {
                Ok(()) => {}
                // The app was removed from the phone, or reinstalled
                Err(e) if e.contains("Unregistered") || e.contains("BadDeviceToken") => {
                    println!("[push] phone gone: {}", e);
                    let _ = register(&device, &json!({ "when": "off" }));
                }
                Err(e) => println!("[push] {}", e),
            }
        });
    }
}

fn wanted(when: &When, idle: f64) -> bool {
    *when == When::Always || idle >= AWAY_SECS
}

async fn send(key: &std::path::Path, target: &Target, collapse: &str, payload: &Value) -> Result<(), String> {
    static CLIENT: Lazy<Result<reqwest::Client, String>> = Lazy::new(|| {
        // Apple speaks only HTTP/2
        reqwest::Client::builder().http2_prior_knowledge().timeout(std::time::Duration::from_secs(20)).build().map_err(|e| e.to_string())
    });
    let host = if target.sandbox { "api.sandbox.push.apple.com" } else { "api.push.apple.com" };
    let response = CLIENT
        .as_ref()
        .map_err(Clone::clone)?
        .post(format!("https://{}/3/device/{}", host, target.token))
        .bearer_auth(provider_token(key, &target.team)?)
        .header("apns-topic", &target.topic)
        .header("apns-push-type", "alert")
        // Only the newest per session stays on the lock screen
        .header("apns-collapse-id", collapse.chars().take(64).collect::<String>())
        .body(payload.to_string())
        .send()
        .await
        .map_err(|e| format!("{:?}", e))?;
    if response.status().is_success() {
        return Ok(());
    }
    let status = response.status();
    Err(format!("Apple refused: {} {}", status, response.text().await.unwrap_or_default()))
}

fn key_file() -> Option<PathBuf> {
    let dir = get_db_path().parent()?.to_path_buf();
    std::fs::read_dir(dir).ok()?.flatten().map(|f| f.path()).find(|p| key_id(p).is_some())
}

fn key_id(path: &std::path::Path) -> Option<String> {
    let id = path.file_name()?.to_str()?.strip_prefix("AuthKey_")?.strip_suffix(".p8")?;
    (!id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric())).then(|| id.to_string())
}

/// Apple wants a token reused for 20 to 60 minutes.
fn provider_token(key: &std::path::Path, team: &str) -> Result<String, String> {
    static LAST: Lazy<Mutex<HashMap<(PathBuf, String), (i64, String)>>> = Lazy::new(Default::default);
    let now = chrono::Utc::now().timestamp();
    let slot = (key.to_path_buf(), team.to_string());
    let mut last = LAST.lock();
    if let Some((at, token)) = last.get(&slot).filter(|(at, _)| now - at < 45 * 60) {
        let _ = at;
        return Ok(token.clone());
    }
    let pem = std::fs::read_to_string(key).map_err(|e| e.to_string())?;
    let token = sign(&pem, &key_id(key).ok_or("Not a key file")?, team, now)?;
    last.insert(slot, (now, token.clone()));
    Ok(token)
}

fn sign(pem: &str, key_id: &str, team: &str, now: i64) -> Result<String, String> {
    let der: String = pem.lines().filter(|l| !l.starts_with("-----")).map(str::trim).collect();
    let der = base64::engine::general_purpose::STANDARD.decode(der).map_err(|e| e.to_string())?;
    let random = ring::rand::SystemRandom::new();
    let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &der, &random).map_err(|e| e.to_string())?;
    let part = |v: Value| URL_SAFE_NO_PAD.encode(v.to_string());
    let claims = format!("{}.{}", part(json!({ "alg": "ES256", "kid": key_id })), part(json!({ "iss": team, "iat": now })));
    let signature = pair.sign(&random, claims.as_bytes()).map_err(|e| e.to_string())?;
    Ok(format!("{}.{}", claims, URL_SAFE_NO_PAD.encode(signature)))
}

/// Seconds since anyone touched this Mac's keyboard or mouse.
#[cfg(target_os = "macos")]
fn idle_secs() -> f64 {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventSourceSecondsSinceLastEventType(state: i32, event: u32) -> f64;
    }
    // Combined session state, any input event
    unsafe { CGEventSourceSecondsSinceLastEventType(0, u32::MAX) }
}

#[cfg(not(target_os = "macos"))]
fn idle_secs() -> f64 {
    f64::MAX
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::signature::{KeyPair, UnparsedPublicKey, ECDSA_P256_SHA256_FIXED};

    fn pem() -> (String, Vec<u8>) {
        let random = ring::rand::SystemRandom::new();
        let der = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, &random).unwrap();
        let pair = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_FIXED_SIGNING, der.as_ref(), &random).unwrap();
        let text = base64::engine::general_purpose::STANDARD.encode(der.as_ref());
        (format!("-----BEGIN PRIVATE KEY-----\n{}\n{}\n-----END PRIVATE KEY-----\n", &text[..64], &text[64..]), pair.public_key().as_ref().to_vec())
    }

    #[test]
    fn provider_tokens_check_out() {
        let (pem, public) = pem();
        let token = sign(&pem, "KEY1", "TEAM1", 1_800_000_000).unwrap();
        let (claims, signature) = token.rsplit_once('.').unwrap();
        UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, public).verify(claims.as_bytes(), &URL_SAFE_NO_PAD.decode(signature).unwrap()).unwrap();
        let read = |part: &str| -> Value { serde_json::from_slice(&URL_SAFE_NO_PAD.decode(part).unwrap()).unwrap() };
        let (head, body) = claims.split_once('.').unwrap();
        assert_eq!((read(head), read(body)), (json!({ "alg": "ES256", "kid": "KEY1" }), json!({ "iss": "TEAM1", "iat": 1_800_000_000 })));
    }

    #[test]
    fn only_key_files_count_and_away_means_untouched() {
        assert_eq!(key_id("/x/AuthKey_AB12.p8".as_ref()).as_deref(), Some("AB12"));
        assert_eq!(key_id("/x/AuthKey_.p8".as_ref()), None);
        assert_eq!(key_id("/x/other.p8".as_ref()), None);
        assert!(!wanted(&When::Away, 5.0) && wanted(&When::Away, 300.0) && wanted(&When::Always, 0.0));
    }

    /// Reaches Apple's test service with a made-up key: it must understand the
    /// request well enough to say the key is wrong. Run by hand: `--ignored`.
    #[tokio::test]
    #[ignore]
    async fn apple_understands_us() {
        let path = std::env::temp_dir().join("AuthKey_ABCDE12345.p8");
        std::fs::write(&path, pem().0).unwrap();
        let target = Target { token: "a".repeat(64), topic: "com.example.app".into(), team: "ABCDE12345".into(), sandbox: true, when: When::Always };
        let e = send(&path, &target, "s", &json!({ "aps": { "alert": "x" } })).await.unwrap_err();
        assert!(e.contains("InvalidProviderToken"), "{}", e);
    }
}
