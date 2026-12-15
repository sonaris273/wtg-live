//! Signed tokens: `base64url(json payload) + "." + base64url(HMAC-SHA256)`.
//!
//! The signing key is persisted by the server so tokens survive restarts (spec 8.2, D7).
//! Room ids carry 4 check characters derived from the same key, so the server can tell a room
//! id it issued from a guessed one without keeping a database.

use crate::ids::{CallId, Pid, RoomId, chars_from_bytes};
use crate::msg::Role;
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// Maximum token length accepted from the network.
pub const MAX_TOKEN_BYTES: usize = 1024;
/// Host tokens live 90 days.
pub const HOST_TOKEN_SECS: u64 = 90 * 24 * 3600;
/// Session tokens live 12 hours at most.
pub const SESSION_TOKEN_SECS: u64 = 12 * 3600;
/// Admin tokens (deck editor, deviation 27) live 8 hours.
pub const ADMIN_TOKEN_SECS: u64 = 8 * 3600;

/// An admin token's payload. Signed under its own MAC domain, so a host or session token can never be
/// taken for an admin token, nor the other way round.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminPayload {
    /// Always `"admin"`.
    pub role: String,
    pub iat: u64,
    pub exp: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TokenKind {
    Host,
    Session,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenPayload {
    pub kind: TokenKind,
    pub room: RoomId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<Pid>,
    pub role: Role,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call: Option<CallId>,
    #[serde(default)]
    pub admitted: bool,
    pub iat: u64,
    pub exp: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenError {
    Malformed,
    BadSignature,
    Expired,
}

/// Server secret material.
#[derive(Clone)]
pub struct Keys {
    secret: [u8; 32],
}

impl std::fmt::Debug for Keys {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Keys(..)")
    }
}

impl Keys {
    pub fn new(secret: [u8; 32]) -> Self {
        Self { secret }
    }

    fn mac(&self, domain: &[u8], data: &[u8]) -> HmacSha256 {
        // new_from_slice only fails for invalid key lengths, which HMAC does not have.
        let mut m = match HmacSha256::new_from_slice(&self.secret) {
            Ok(m) => m,
            Err(_) => unreachable_mac(),
        };
        m.update(domain);
        m.update(data);
        m
    }

    /// Creates a room id from 8 random characters plus 4 check characters.
    pub fn room_id(&self, random_bytes: &[u8]) -> RoomId {
        let random = chars_from_bytes(random_bytes, 8);
        let check = self.room_check(&random);
        // Both parts are alphabet characters, so this always parses.
        RoomId::from_parts(&random, &check).unwrap_or_else(|| RoomId::from_random(random_bytes))
    }

    fn room_check(&self, random: &str) -> String {
        let tag = self.mac(b"room:", random.as_bytes()).finalize().into_bytes();
        chars_from_bytes(&tag, 4)
    }

    /// Whether this server issued the room id (check characters match).
    pub fn room_valid(&self, room: &RoomId) -> bool {
        let check = self.room_check(room.random_part());
        ct_eq(check.as_bytes(), &room.as_str().as_bytes()[8..12])
    }

    pub fn sign(&self, payload: &TokenPayload) -> String {
        let json = serde_json::to_vec(payload).unwrap_or_default();
        let body = B64.encode(json);
        let sig = self.mac(b"token:", body.as_bytes()).finalize().into_bytes();
        format!("{body}.{}", B64.encode(sig))
    }

    /// Signs an admin token valid from `now` for [`ADMIN_TOKEN_SECS`].
    pub fn sign_admin(&self, now: u64) -> String {
        let p = AdminPayload { role: "admin".into(), iat: now, exp: now + ADMIN_TOKEN_SECS };
        let body = B64.encode(serde_json::to_vec(&p).unwrap_or_default());
        let sig = self.mac(b"admin:", body.as_bytes()).finalize().into_bytes();
        format!("{body}.{}", B64.encode(sig))
    }

    /// Verifies an admin token (signature under the admin domain, role, expiry).
    pub fn verify_admin(&self, token: &str, now: u64) -> Result<AdminPayload, TokenError> {
        if token.len() > MAX_TOKEN_BYTES {
            return Err(TokenError::Malformed);
        }
        let (body, sig) = token.split_once('.').ok_or(TokenError::Malformed)?;
        let sig = B64.decode(sig).map_err(|_| TokenError::Malformed)?;
        self.mac(b"admin:", body.as_bytes()).verify_slice(&sig).map_err(|_| TokenError::BadSignature)?;
        let json = B64.decode(body).map_err(|_| TokenError::Malformed)?;
        let p: AdminPayload = serde_json::from_slice(&json).map_err(|_| TokenError::Malformed)?;
        if p.role != "admin" {
            return Err(TokenError::Malformed);
        }
        if now >= p.exp {
            return Err(TokenError::Expired);
        }
        Ok(p)
    }

    /// Verifies signature and expiry. `now` is in seconds since the Unix epoch.
    pub fn verify(&self, token: &str, now: u64) -> Result<TokenPayload, TokenError> {
        if token.len() > MAX_TOKEN_BYTES {
            return Err(TokenError::Malformed);
        }
        let (body, sig) = token.split_once('.').ok_or(TokenError::Malformed)?;
        let sig = B64.decode(sig).map_err(|_| TokenError::Malformed)?;
        self.mac(b"token:", body.as_bytes()).verify_slice(&sig).map_err(|_| TokenError::BadSignature)?;
        let json = B64.decode(body).map_err(|_| TokenError::Malformed)?;
        let p: TokenPayload = serde_json::from_slice(&json).map_err(|_| TokenError::Malformed)?;
        if now >= p.exp {
            return Err(TokenError::Expired);
        }
        Ok(p)
    }
}

#[allow(clippy::panic)]
fn unreachable_mac() -> ! {
    panic!("HMAC accepts keys of any length")
}

/// Constant-time byte comparison.
pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Hashes a host access code with a salt: `salt$hex(sha256(salt || code))`.
pub fn hash_code(salt: &str, code: &str) -> String {
    let mut h = Sha256::new();
    h.update(salt.as_bytes());
    h.update(code.as_bytes());
    let digest = h.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    format!("{salt}${hex}")
}

/// Checks a host access code against configured salted hashes.
pub fn verify_code(hashes: &[String], code: &str) -> bool {
    let mut ok = false;
    for entry in hashes {
        if let Some((salt, _)) = entry.split_once('$') {
            // Evaluate every entry to keep timing independent of the position.
            ok |= ct_eq(hash_code(salt, code).as_bytes(), entry.as_bytes());
        }
    }
    ok
}

#[cfg(test)]
mod tests {
    use super::*;

    fn keys() -> Keys {
        Keys::new([7u8; 32])
    }

    fn payload(exp: u64) -> TokenPayload {
        TokenPayload {
            kind: TokenKind::Session,
            room: keys().room_id(&[1u8; 32]),
            pid: Pid::parse("abcdefghjkmn"),
            role: Role::Guest,
            call: None,
            admitted: false,
            iat: 100,
            exp,
        }
    }

    #[test]
    fn sign_and_verify() {
        let k = keys();
        let t = k.sign(&payload(200));
        assert_eq!(k.verify(&t, 150).unwrap(), payload(200));
    }

    #[test]
    fn expiry_is_enforced() {
        let k = keys();
        let t = k.sign(&payload(200));
        assert_eq!(k.verify(&t, 200), Err(TokenError::Expired));
    }

    #[test]
    fn tampering_is_detected() {
        let k = keys();
        let t = k.sign(&payload(200));
        let (body, sig) = t.split_once('.').unwrap();
        let mut p = payload(200);
        p.admitted = true;
        let forged_body = B64.encode(serde_json::to_vec(&p).unwrap());
        assert_eq!(k.verify(&format!("{forged_body}.{sig}"), 150), Err(TokenError::BadSignature));
        assert_eq!(Keys::new([8u8; 32]).verify(&t, 150), Err(TokenError::BadSignature));
        assert_eq!(k.verify(body, 150), Err(TokenError::Malformed));
        assert_eq!(k.verify(&"a".repeat(2000), 150), Err(TokenError::Malformed));
    }

    #[test]
    fn room_ids_carry_check_characters() {
        let k = keys();
        let r = k.room_id(&[9u8; 32]);
        assert!(k.room_valid(&r));
        let mut s = r.as_str().to_string();
        let last = if s.ends_with('a') { 'b' } else { 'a' };
        s.pop();
        s.push(last);
        assert!(!k.room_valid(&RoomId::parse(&s).unwrap()));
        assert!(!Keys::new([1u8; 32]).room_valid(&r));
    }

    #[test]
    fn admin_tokens_are_their_own_kind() {
        let k = keys();
        let a = k.sign_admin(100);
        assert_eq!(k.verify_admin(&a, 101).unwrap().role, "admin");
        assert_eq!(k.verify_admin(&a, 100 + ADMIN_TOKEN_SECS), Err(TokenError::Expired));
        // A host or session token is never an admin token, and an admin token is not a session token.
        let mut host = payload(10_000);
        host.kind = TokenKind::Host;
        host.role = Role::Host;
        assert_eq!(k.verify_admin(&k.sign(&host), 150), Err(TokenError::BadSignature));
        assert_eq!(k.verify_admin(&k.sign(&payload(10_000)), 150), Err(TokenError::BadSignature));
        assert!(k.verify(&a, 101).is_err());
        assert_eq!(Keys::new([8u8; 32]).verify_admin(&a, 101), Err(TokenError::BadSignature));
        assert_eq!(k.verify_admin("x", 101), Err(TokenError::Malformed));
    }

    #[test]
    fn host_codes() {
        let h = hash_code("salt1", "geheim");
        assert!(verify_code(std::slice::from_ref(&h), "geheim"));
        assert!(!verify_code(std::slice::from_ref(&h), "Geheim"));
        assert!(!verify_code(&["garbage".into()], "geheim"));
    }
}
