//! Deck storage for the admin editor (deviation 27).
//!
//! The built-in deck is compiled into the web app and is the default and the fallback. An edited deck is
//! stored under `deck_dir`:
//!
//! ```text
//! deck_dir/current              id of the current version (one line)
//! deck_dir/versions/<id>.json   every saved version {id, at, slides}, kept
//! deck_dir/media/<sha256>.<ext> uploaded images, named by content hash; ext from the magic bytes
//! ```
//!
//! Every write goes to a temporary file in the same directory, is flushed to disk and then renamed over
//! the target, so a crash leaves either the old or the new file. Nothing a client sends is ever used as a
//! file name: version ids are made here, media names are the hash of the bytes.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::Write;
use std::path::{Path, PathBuf};
use wtg_proto::deck_id_ok;

/// The id of the deck compiled into the web app.
pub const BUILTIN: &str = "builtin";
/// Most slides a deck may have.
pub const MAX_SLIDES: usize = 200;
/// Most layers a slide may have.
pub const MAX_LAYERS: usize = 8;
/// Largest rendered slide image accepted (bytes).
pub const MAX_SLIDE_BYTES: usize = 6 * 1024 * 1024;
/// Largest original image accepted (bytes), kept so the crop can be changed later.
pub const MAX_ORIG_BYTES: usize = 20 * 1024 * 1024;
/// Largest side of an original image (pixels); larger images are refused.
pub const MAX_ORIG_SIDE: u32 = 12_000;
/// A rendered slide is exactly this size.
pub const SLIDE_W: u32 = 1920;
pub const SLIDE_H: u32 = 1080;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Crop {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// One layer, as in `web/src/ui/types.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum Layer {
    Img {
        src: String,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        crop: Crop,
    },
    Video {
        src: String,
        poster: String,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        crop: Crop,
        radius: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        rot: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shadow: Option<bool>,
    },
}

/// How an uploaded slide was cut from its original, so the crop can be changed without a new upload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    /// The original image (`/media/<hash>.<ext>`).
    pub orig: String,
    /// `fill` (cover) or `fit` (contain, bars filled).
    pub mode: String,
    /// Zoom on top of the mode's base scale, 1..=8.
    pub zoom: f64,
    /// Centre of the frame in the original, as fractions of its width and height.
    pub cx: f64,
    pub cy: f64,
}

/// Where the other person's video sits on this slide during a call (deviation 28): centre and diameter in
/// slide pixels; `tight` marks a slide without a real free area (the presenter may move his video there).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Spot {
    pub x: u32,
    pub y: u32,
    pub d: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tight: bool,
}

/// Smallest and largest spot diameter, slide pixels.
pub const SPOT_MIN_D: u32 = 120;
pub const SPOT_MAX_D: u32 = 900;

impl Spot {
    pub fn valid(&self) -> bool {
        (SPOT_MIN_D..=SPOT_MAX_D).contains(&self.d)
            && 2 * self.x >= self.d
            && 2 * self.x + self.d <= 2 * SLIDE_W
            && 2 * self.y >= self.d
            && 2 * self.y + self.d <= 2 * SLIDE_H
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Slide {
    pub title: String,
    /// `price` for the live price slide; absent for ordinary slides.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub layers: Vec<Layer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edit: Option<Edit>,
    /// The video spot (deviation 28); absent: the page's fallback place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spot: Option<Spot>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Version {
    pub id: String,
    /// Saved at, ms since the Unix epoch.
    pub at: u64,
    pub slides: Vec<Slide>,
}

/// An entry of the versions list.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct VersionInfo {
    pub id: String,
    pub at: u64,
    pub n: usize,
}

/// The kinds of image the server stores, from the magic bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageKind {
    Png,
    Jpeg,
    Webp,
}

impl ImageKind {
    pub fn ext(self) -> &'static str {
        match self {
            ImageKind::Png => "png",
            ImageKind::Jpeg => "jpg",
            ImageKind::Webp => "webp",
        }
    }
    pub fn content_type(self) -> &'static str {
        match self {
            ImageKind::Png => "image/png",
            ImageKind::Jpeg => "image/jpeg",
            ImageKind::Webp => "image/webp",
        }
    }
    pub fn from_ext(ext: &str) -> Option<Self> {
        match ext {
            "png" => Some(ImageKind::Png),
            "jpg" => Some(ImageKind::Jpeg),
            "webp" => Some(ImageKind::Webp),
            _ => None,
        }
    }
}

/// Type and pixel size from the file's first bytes; `None` for anything that is not a PNG, JPEG or WebP
/// whose header names a size.
pub fn sniff(b: &[u8]) -> Option<(ImageKind, u32, u32)> {
    let be16 = |i: usize| Some(u32::from(u16::from_be_bytes([*b.get(i)?, *b.get(i + 1)?])));
    let le16 = |i: usize| Some(u32::from(u16::from_le_bytes([*b.get(i)?, *b.get(i + 1)?])));
    let be32 = |i: usize| Some(u32::from_be_bytes([*b.get(i)?, *b.get(i + 1)?, *b.get(i + 2)?, *b.get(i + 3)?]));
    let le24 =
        |i: usize| Some(u32::from(*b.get(i)?) | u32::from(*b.get(i + 1)?) << 8 | u32::from(*b.get(i + 2)?) << 16);
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        if b.get(12..16)? != b"IHDR" {
            return None;
        }
        return Some((ImageKind::Png, be32(16)?, be32(20)?));
    }
    if b.starts_with(b"\xff\xd8\xff") {
        // Walk the segments to the first start-of-frame marker.
        let mut i = 2;
        while i + 9 < b.len() {
            if b[i] != 0xff {
                return None;
            }
            let m = b[i + 1];
            if m == 0xff {
                i += 1;
                continue;
            }
            let len = be16(i + 2)? as usize;
            let sof = matches!(m, 0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf);
            if sof {
                return Some((ImageKind::Jpeg, be16(i + 7)?, be16(i + 5)?));
            }
            i += 2 + len;
        }
        return None;
    }
    if b.get(0..4)? == b"RIFF" && b.get(8..12)? == b"WEBP" {
        return match b.get(12..16)? {
            b"VP8 " => {
                if b.get(23..26)? != [0x9d, 0x01, 0x2a] {
                    return None;
                }
                Some((ImageKind::Webp, le16(26)? & 0x3fff, le16(28)? & 0x3fff))
            }
            b"VP8L" => {
                if *b.get(20)? != 0x2f {
                    return None;
                }
                let v = u32::from_le_bytes([*b.get(21)?, *b.get(22)?, *b.get(23)?, *b.get(24)?]);
                Some((ImageKind::Webp, (v & 0x3fff) + 1, ((v >> 14) & 0x3fff) + 1))
            }
            b"VP8X" => Some((ImageKind::Webp, le24(24)? + 1, le24(27)? + 1)),
            _ => None,
        };
    }
    None
}

/// A media name made by this server: 64 hex digits, a dot, a known extension.
pub fn media_name_ok(name: &str) -> Option<ImageKind> {
    let (hash, ext) = name.split_once('.')?;
    let ok = hash.len() == 64 && hash.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
    if ok { ImageKind::from_ext(ext) } else { None }
}

/// Built-in assets a layer may point to (shipped with the web app).
fn builtin_asset(src: &str) -> bool {
    let ok_name = |s: &str| !s.is_empty() && s.len() <= 32 && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_');
    if let Some(n) = src.strip_prefix("/folien/").and_then(|s| s.strip_suffix(".webp")) {
        return ok_name(n);
    }
    if let Some(rest) = src.strip_prefix("/video/") {
        return rest.strip_suffix(".mp4").or_else(|| rest.strip_suffix(".jpg")).is_some_and(ok_name);
    }
    false
}

pub struct Store {
    dir: PathBuf,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Store { dir }
    }

    fn versions(&self) -> PathBuf {
        self.dir.join("versions")
    }

    pub fn media_dir(&self) -> PathBuf {
        self.dir.join("media")
    }

    fn media_exists(&self, src: &str) -> bool {
        src.strip_prefix("/media/")
            .and_then(|n| media_name_ok(n).map(|_| n))
            .is_some_and(|n| self.media_dir().join(n).is_file())
    }

    /// Checks a deck sent by the editor. Every image must be built in or uploaded here.
    pub fn validate(&self, slides: &[Slide]) -> Result<(), String> {
        if slides.is_empty() || slides.len() > MAX_SLIDES {
            return Err(format!("1..={MAX_SLIDES} slides"));
        }
        let fin = |v: f64| v.is_finite() && v.abs() <= 100_000.0;
        let crop_ok = |c: &Crop| fin(c.x) && fin(c.y) && fin(c.w) && fin(c.h) && c.w > 0.0 && c.h > 0.0;
        let src_ok = |s: &str| builtin_asset(s) || self.media_exists(s);
        let mut prices = 0;
        for (i, s) in slides.iter().enumerate() {
            let n = i + 1;
            if s.title.chars().count() > 200 || s.title.chars().any(char::is_control) {
                return Err(format!("slide {n}: title"));
            }
            match s.kind.as_deref() {
                None => {}
                Some("price") => prices += 1,
                Some(_) => return Err(format!("slide {n}: kind")),
            }
            if s.layers.is_empty() || s.layers.len() > MAX_LAYERS {
                return Err(format!("slide {n}: 1..={MAX_LAYERS} layers"));
            }
            for l in &s.layers {
                let ok = match l {
                    Layer::Img { src, x, y, w, h, crop } => {
                        src_ok(src) && fin(*x) && fin(*y) && fin(*w) && fin(*h) && *w > 0.0 && *h > 0.0 && crop_ok(crop)
                    }
                    Layer::Video { src, poster, x, y, w, h, crop, radius, rot, .. } => {
                        builtin_asset(src)
                            && builtin_asset(poster)
                            && [*x, *y, *w, *h, *radius, rot.unwrap_or(0.0)].iter().all(|v| fin(*v))
                            && *w > 0.0
                            && *h > 0.0
                            && crop_ok(crop)
                    }
                };
                if !ok {
                    return Err(format!("slide {n}: layer"));
                }
            }
            if s.spot.is_some_and(|p| !p.valid()) {
                return Err(format!("slide {n}: spot"));
            }
            if let Some(e) = &s.edit {
                let ok = self.media_exists(&e.orig)
                    && (e.mode == "fill" || e.mode == "fit")
                    && e.zoom.is_finite()
                    && (1.0..=8.0).contains(&e.zoom)
                    && [e.cx, e.cy].iter().all(|v| v.is_finite() && (-1.0..=2.0).contains(v));
                if !ok {
                    return Err(format!("slide {n}: edit"));
                }
            }
        }
        if prices > 1 {
            return Err("at most one price slide".into());
        }
        Ok(())
    }

    /// The current version's id, `builtin` if none was saved.
    pub fn current_id(&self) -> String {
        match std::fs::read_to_string(self.dir.join("current")) {
            Ok(s) if deck_id_ok(s.trim()) => s.trim().to_string(),
            Ok(_) => {
                tracing::warn!(dir = %self.dir.display(), "deck: unreadable `current`, using the built-in deck");
                BUILTIN.into()
            }
            Err(_) => BUILTIN.into(),
        }
    }

    /// Loads a saved version; `None` if it does not exist or does not parse.
    pub fn load(&self, id: &str) -> Option<Version> {
        if !deck_id_ok(id) || id == BUILTIN {
            return None;
        }
        let path = self.versions().join(format!("{id}.json"));
        let text = std::fs::read_to_string(&path).ok()?;
        match serde_json::from_str::<Version>(&text) {
            Ok(v) if v.id == id => Some(v),
            Ok(_) | Err(_) => {
                tracing::warn!(path = %path.display(), "deck: version does not parse");
                None
            }
        }
    }

    /// The current deck: `None` means the built-in deck (none saved, or the saved one is broken, which is
    /// logged).
    pub fn current(&self) -> Option<Version> {
        let id = self.current_id();
        if id == BUILTIN {
            return None;
        }
        let v = self.load(&id);
        if v.is_none() {
            tracing::warn!(id = %id, "deck: current version missing or broken, using the built-in deck");
        }
        v
    }

    /// Saved versions, newest first.
    pub fn list(&self) -> Vec<VersionInfo> {
        let Ok(rd) = std::fs::read_dir(self.versions()) else { return vec![] };
        let mut out: Vec<VersionInfo> = rd
            .filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().to_str().and_then(|n| n.strip_suffix(".json")).map(str::to_string))
            .filter_map(|id| self.load(&id))
            .map(|v| VersionInfo { id: v.id, at: v.at, n: v.slides.len() })
            .collect();
        out.sort_by(|a, b| b.at.cmp(&a.at).then(b.id.cmp(&a.id)));
        out
    }

    /// Saves a new version and makes it current. `at` is the wall clock in ms, `rand` makes the id unique.
    pub fn save(&self, slides: Vec<Slide>, at: u64, rand: u32) -> Result<Version, String> {
        self.validate(&slides)?;
        let id = format!("v{at}-{:04x}", rand & 0xffff);
        let v = Version { id: id.clone(), at, slides };
        let json = serde_json::to_vec(&v).map_err(|e| e.to_string())?;
        write_atomic(&self.versions().join(format!("{id}.json")), &json)?;
        write_atomic(&self.dir.join("current"), format!("{id}\n").as_bytes())?;
        Ok(v)
    }

    /// Stores an uploaded image under its content hash. `slide`: a rendered slide, exactly 1920x1080;
    /// otherwise an original. Returns the path it is served at.
    pub fn put_media(&self, bytes: &[u8], slide: bool) -> Result<String, String> {
        let max = if slide { MAX_SLIDE_BYTES } else { MAX_ORIG_BYTES };
        if bytes.len() > max {
            return Err("too_large".into());
        }
        let Some((kind, w, h)) = sniff(bytes) else { return Err("not_an_image".into()) };
        if slide && (w, h) != (SLIDE_W, SLIDE_H) {
            return Err("wrong_size".into());
        }
        if w == 0 || h == 0 || w > MAX_ORIG_SIDE || h > MAX_ORIG_SIDE {
            return Err("wrong_size".into());
        }
        let hex: String = Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect();
        let name = format!("{hex}.{}", kind.ext());
        let path = self.media_dir().join(&name);
        if !path.is_file() {
            write_atomic(&path, bytes)?;
        }
        Ok(format!("/media/{name}"))
    }

    /// Reads a stored image by its served name.
    pub fn media(&self, name: &str) -> Option<(ImageKind, Vec<u8>)> {
        let kind = media_name_ok(name)?;
        let bytes = std::fs::read(self.media_dir().join(name)).ok()?;
        Some((kind, bytes))
    }
}

/// Writes `bytes` to a temporary file next to `path`, flushes it and renames it over `path`.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("no parent directory")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let mut r = [0u8; 8];
    rand::fill(&mut r);
    let tmp = dir.join(format!(".tmp-{}", r.iter().map(|b| format!("{b:02x}")).collect::<String>()));
    let res = (|| {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, path)
    })();
    if let Err(e) = res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("{}: {e}", path.display()));
    }
    // Make the rename itself durable.
    if let Ok(d) = std::fs::File::open(dir) {
        let _ = d.sync_all();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("wtg-deck-test-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    fn img(src: &str) -> Layer {
        Layer::Img {
            src: src.into(),
            x: 0.0,
            y: 0.0,
            w: 1920.0,
            h: 1080.0,
            crop: Crop { x: 0.0, y: 0.0, w: 1920.0, h: 1080.0 },
        }
    }

    fn slide(title: &str, src: &str) -> Slide {
        Slide { title: title.into(), kind: None, layers: vec![img(src)], edit: None, spot: None }
    }

    /// A minimal PNG header of the given size (enough for `sniff`).
    pub(crate) fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
        b.extend(w.to_be_bytes());
        b.extend(h.to_be_bytes());
        b.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
        b
    }

    #[test]
    fn versions_are_kept_and_the_current_one_moves() {
        let s = Store::new(tmpdir("versions"));
        assert_eq!(s.current_id(), BUILTIN);
        assert!(s.current().is_none());
        let a = s.save(vec![slide("A", "/folien/s01.webp")], 1000, 1).unwrap();
        let b = s.save(vec![slide("A", "/folien/s01.webp"), slide("B", "/folien/s02.webp")], 2000, 2).unwrap();
        assert_eq!(s.current_id(), b.id);
        assert_eq!(s.current().unwrap().slides.len(), 2);
        assert_eq!(s.load(&a.id).unwrap().slides.len(), 1, "older versions stay loadable");
        let l = s.list();
        assert_eq!(l.iter().map(|v| v.n).collect::<Vec<_>>(), vec![2, 1], "newest first");
        // No temporary files are left behind.
        let left: Vec<_> =
            std::fs::read_dir(s.versions()).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name()).collect();
        assert!(left.iter().all(|n| !n.to_string_lossy().starts_with(".tmp")), "{left:?}");
        let _ = std::fs::remove_dir_all(&s.dir);
    }

    #[test]
    fn broken_files_fall_back_to_the_builtin_deck() {
        let s = Store::new(tmpdir("broken"));
        let v = s.save(vec![slide("A", "/folien/s01.webp")], 1000, 1).unwrap();
        std::fs::write(s.versions().join(format!("{}.json", v.id)), "{not json").unwrap();
        assert!(s.current().is_none(), "broken current version: built-in deck");
        std::fs::write(s.dir.join("current"), "../../etc/passwd\n").unwrap();
        assert_eq!(s.current_id(), BUILTIN);
        assert!(s.load("../x").is_none() && s.load(BUILTIN).is_none());
        let _ = std::fs::remove_dir_all(&s.dir);
    }

    #[test]
    fn decks_are_bounded() {
        let s = Store::new(tmpdir("bounds"));
        assert!(s.validate(&[]).is_err());
        assert!(s.validate(&vec![slide("A", "/folien/s01.webp"); MAX_SLIDES + 1]).is_err());
        assert!(s.validate(&[slide("A", "/folien/s01.webp")]).is_ok());
        for bad in ["/etc/passwd", "/folien/../x.webp", "https://evil/x.webp", "/media/abc.webp", "/media/../current"] {
            assert!(s.validate(&[slide("A", bad)]).is_err(), "{bad}");
        }
        let mut p = slide("P", "/folien/s16.webp");
        p.kind = Some("price".into());
        assert!(s.validate(&[p.clone()]).is_ok());
        assert!(s.validate(&[p.clone(), p.clone()]).is_err(), "one price slide at most");
        p.kind = Some("html".into());
        assert!(s.validate(&[p]).is_err());
        let mut t = slide(&"x".repeat(201), "/folien/s01.webp");
        assert!(s.validate(&[t.clone()]).is_err());
        t.title = "a\u{7}b".into();
        assert!(s.validate(&[t]).is_err());
        let mut nan = slide("A", "/folien/s01.webp");
        nan.layers = vec![Layer::Img {
            src: "/folien/s01.webp".into(),
            x: f64::NAN,
            y: 0.0,
            w: 1.0,
            h: 1.0,
            crop: Crop { x: 0.0, y: 0.0, w: 1.0, h: 1.0 },
        }];
        assert!(s.validate(&[nan]).is_err());
        // Video spots (deviation 28): inside the slide, size bounded; `tight` optional; additive.
        let mut v = slide("A", "/folien/s01.webp");
        for ok in [(1500, 400, 300, false), (60, 60, 120, true), (450, 450, 900, false), (1470, 630, 900, true)] {
            v.spot = Some(Spot { x: ok.0, y: ok.1, d: ok.2, tight: ok.3 });
            assert!(s.validate(&[v.clone()]).is_ok(), "{ok:?}");
        }
        for bad in
            [(59, 400, 120), (1861, 400, 120), (900, 59, 120), (900, 1021, 120), (900, 500, 119), (900, 500, 901)]
        {
            v.spot = Some(Spot { x: bad.0, y: bad.1, d: bad.2, tight: false });
            assert!(s.validate(&[v.clone()]).is_err(), "{bad:?}");
        }
        let j: Slide = serde_json::from_str(
            r#"{"title":"A","layers":[{"type":"img","src":"/folien/s01.webp","x":0,"y":0,"w":1920,"h":1080,"crop":{"x":0,"y":0,"w":1920,"h":1080}}],"spot":{"x":1500,"y":400,"d":300,"tight":true}}"#,
        )
        .unwrap();
        assert_eq!(j.spot, Some(Spot { x: 1500, y: 400, d: 300, tight: true }));
        assert!(
            serde_json::from_str::<Slide>(r#"{"title":"A","layers":[],"spot":{"x":1,"y":1,"d":1,"z":1}}"#).is_err()
        );
        let old: Slide = serde_json::from_str(
            r#"{"title":"A","layers":[{"type":"img","src":"/folien/s01.webp","x":0,"y":0,"w":1920,"h":1080,"crop":{"x":0,"y":0,"w":1920,"h":1080}}]}"#,
        )
        .unwrap();
        assert_eq!(old.spot, None, "a deck saved before spots still loads");
        assert!(!serde_json::to_string(&old).unwrap().contains("spot"));
        // Uploaded media count only once they exist here.
        let src = s.put_media(&png(1920, 1080), true).unwrap();
        assert!(s.validate(&[slide("A", &src)]).is_ok());
        let mut e = slide("A", &src);
        e.edit = Some(Edit { orig: src.clone(), mode: "fill".into(), zoom: 1.5, cx: 0.5, cy: 0.5 });
        assert!(s.validate(&[e.clone()]).is_ok());
        e.edit = Some(Edit { orig: src.clone(), mode: "stretch".into(), zoom: 1.5, cx: 0.5, cy: 0.5 });
        assert!(s.validate(&[e]).is_err());
        // Unknown fields are refused when parsing.
        assert!(serde_json::from_str::<Slide>(r#"{"title":"a","layers":[],"onclick":"x"}"#).is_err());
        let _ = std::fs::remove_dir_all(&s.dir);
    }

    #[test]
    fn uploads_are_checked_by_content() {
        let s = Store::new(tmpdir("media"));
        assert_eq!(s.put_media(b"<svg xmlns='http://www.w3.org/2000/svg'/>", false), Err("not_an_image".into()));
        assert_eq!(s.put_media(b"<html><script>", false), Err("not_an_image".into()));
        assert_eq!(s.put_media(b"GIF89a....", false), Err("not_an_image".into()));
        assert_eq!(s.put_media(&png(1280, 720), true), Err("wrong_size".into()), "a slide is 1920x1080");
        assert_eq!(s.put_media(&png(20_000, 100), false), Err("wrong_size".into()));
        let mut big = png(100, 100);
        big.resize(MAX_ORIG_BYTES + 1, 0);
        assert_eq!(s.put_media(&big, false), Err("too_large".into()));
        let a = s.put_media(&png(1280, 720), false).unwrap();
        assert!(a.starts_with("/media/") && a.ends_with(".png"));
        assert_eq!(s.put_media(&png(1280, 720), false).unwrap(), a, "same bytes, same name");
        let (k, bytes) = s.media(a.trim_start_matches("/media/")).unwrap();
        assert_eq!((k, bytes), (ImageKind::Png, png(1280, 720)));
        assert!(s.media("../current").is_none() && s.media("x.png").is_none());
        let _ = std::fs::remove_dir_all(&s.dir);
    }

    #[test]
    fn sniff_reads_sizes() {
        assert_eq!(sniff(&png(1920, 1080)), Some((ImageKind::Png, 1920, 1080)));
        // JPEG: SOI, an APP0 segment, then SOF0 with height 720 and width 1280.
        let jpg = [
            0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x03,
            0, 0,
        ];
        assert_eq!(sniff(&jpg), Some((ImageKind::Jpeg, 1280, 720)));
        // WebP VP8X: canvas 1920x1080 stored minus one, 24-bit little endian.
        let mut w = b"RIFF\0\0\0\0WEBPVP8X\x0a\0\0\0\0\0\0\0".to_vec();
        w.extend([0x7f, 0x07, 0x00, 0x37, 0x04, 0x00]);
        assert_eq!(sniff(&w), Some((ImageKind::Webp, 1920, 1080)));
        assert_eq!(sniff(b"RIFF\0\0\0\0WAVEfmt "), None);
    }
}
