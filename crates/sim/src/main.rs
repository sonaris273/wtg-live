//! Runs many seeded simulations: `cargo run -p wtg-sim --release -- [runs] [first_seed]`.

fn main() {
    let mut args = std::env::args().skip(1);
    let runs: u64 = args.next().and_then(|a| a.parse().ok()).unwrap_or(10_000);
    let first: u64 = args.next().and_then(|a| a.parse().ok()).unwrap_or(0);
    let start = std::time::Instant::now();
    let (mut ok, mut failed) = (0u64, 0u64);
    let mut totals = wtg_sim::SimStats::default();
    for seed in first..first + runs {
        match wtg_sim::run_seed(seed) {
            Ok(s) => {
                ok += 1;
                totals.events += s.events;
                totals.messages += s.messages;
                totals.conn_drops += s.conn_drops;
                totals.restarts += s.restarts;
                totals.reloads += s.reloads;
                totals.denials += s.denials;
                totals.ends += s.ends;
            }
            Err(e) => {
                failed += 1;
                eprintln!("FAIL {e}");
            }
        }
    }
    println!(
        "{ok} passed, {failed} failed, {runs} runs in {:.1} s; events {}, messages {}, connection drops {}, server restarts {}, reloads {}, denials {}, calls ended {}",
        start.elapsed().as_secs_f64(),
        totals.events,
        totals.messages,
        totals.conn_drops,
        totals.restarts,
        totals.reloads,
        totals.denials,
        totals.ends
    );
    if failed > 0 {
        std::process::exit(1);
    }
}
