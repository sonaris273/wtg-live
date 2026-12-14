//! Call summaries on disk (spec 15, 14.8): one JSON line per ended call in a file per UTC day,
//! `summaries-YYYY-MM-DD.jsonl`; files older than 30 days are deleted.

use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// Days a summary is kept.
pub const KEEP_DAYS: i64 = 30;

static LAST_CLEANUP_DAY: AtomicU64 = AtomicU64::new(0);

/// Days since 1970-01-01 to a civil date (proleptic Gregorian), after Howard Hinnant's algorithm.
pub fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = yoe + era * 400 + i64::from(m <= 2);
    (y, m, d)
}

/// A civil date to days since 1970-01-01.
pub fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(m);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + i64::from(d) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn file_name(day: i64) -> String {
    let (y, m, d) = civil(day);
    format!("summaries-{y:04}-{m:02}-{d:02}.jsonl")
}

/// The day a summary file belongs to, from its name.
fn day_of(name: &str) -> Option<i64> {
    let date = name.strip_prefix("summaries-")?.strip_suffix(".jsonl")?;
    let mut it = date.split('-');
    let (y, m, d) = (it.next()?.parse().ok()?, it.next()?.parse().ok()?, it.next()?.parse().ok()?);
    Some(days_from_civil(y, m, d))
}

fn today() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| (d.as_secs() / 86_400) as i64).unwrap_or(0)
}

/// Appends one line to today's file and, once a day, deletes files past the retention.
pub fn append(dir: &Path, line: &str) -> std::io::Result<()> {
    append_on(dir, line, today())
}

fn append_on(dir: &Path, line: &str, day: i64) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(dir.join(file_name(day)))?;
    writeln!(f, "{line}")?;
    if LAST_CLEANUP_DAY.swap(day as u64, Ordering::Relaxed) != day as u64 {
        cleanup(dir, day)?;
    }
    Ok(())
}

/// Deletes summary files older than `KEEP_DAYS` before `day`.
pub fn cleanup(dir: &Path, day: i64) -> std::io::Result<()> {
    for e in std::fs::read_dir(dir)? {
        let e = e?;
        let name = e.file_name();
        let Some(name) = name.to_str() else { continue };
        if day_of(name).is_some_and(|d| day - d > KEEP_DAYS) {
            std::fs::remove_file(e.path())?;
            tracing::info!(file = name, "old call summaries deleted");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates_round_trip() {
        assert_eq!(civil(0), (1970, 1, 1));
        assert_eq!(civil(20_436), (2025, 12, 14));
        assert_eq!(civil(19_782), (2024, 2, 29));
        for d in [-1000, 0, 59, 60, 11_016, 20_801, 40_000] {
            let (y, m, dd) = civil(d);
            assert_eq!(days_from_civil(y, m, dd), d);
        }
    }

    #[test]
    fn files_older_than_thirty_days_are_deleted() {
        let dir = std::env::temp_dir().join(format!("wtg-summaries-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let day = days_from_civil(2026, 12, 14);
        append_on(&dir, "{\"old\":1}", day - 31).unwrap();
        append_on(&dir, "{\"edge\":1}", day - 30).unwrap();
        append_on(&dir, "{\"new\":1}", day).unwrap();
        append_on(&dir, "{\"new\":2}", day).unwrap();
        let mut names: Vec<String> =
            std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        names.sort();
        assert_eq!(names, vec!["summaries-2026-11-14.jsonl", "summaries-2026-12-14.jsonl"]);
        let today = std::fs::read_to_string(dir.join("summaries-2026-12-14.jsonl")).unwrap();
        assert_eq!(today.lines().count(), 2);
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
