//! `GET /api/analyze` streams the engine's `info` lines as server-sent events.
//! One long-lived engine serves every request; a newer request, or the browser
//! closing the stream, stops the running search.
use super::UciProcess;
use axum::{extract::{Query, State}, http::StatusCode, response::sse::{Event, Sse}};
use futures_util::{stream, Stream};
use serde::Deserialize;
use std::{convert::Infallible, sync::{atomic::{AtomicU64, Ordering}, Arc}, time::Duration};
use tokio::sync::{mpsc, Mutex};

#[derive(Clone)]
pub struct Analyzer {
    pub engine: Arc<Mutex<UciProcess>>,
    pub latest: Arc<AtomicU64>,
}

#[derive(Deserialize)]
pub struct Params {
    fen: String,
    #[serde(default)]
    moves: String,
    depth: Option<u8>,
    movetime: Option<u64>,
    /// Keep the real move number, so the engine may answer from its opening book.
    #[serde(default)]
    book: bool,
}

/// Builds the UCI commands, refusing anything that could smuggle in another command.
fn commands(p: &Params) -> Option<(String, String)> {
    let mut f: Vec<&str> = p.fen.split(' ').collect();
    let fen_ok = f.len() == 6 && p.fen.chars().all(|c| c.is_ascii_alphanumeric() || " /-".contains(c));
    let moves_ok = p.moves.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ');
    if !fen_ok || !moves_ok {
        return None;
    }
    // The engine answers from its opening book, without searching, up to move 15.
    // The move number does not affect the position, so raise it for analysis.
    let number = f[5].parse::<u32>().ok()?;
    let number = if p.book { number } else { number.max(16) }.to_string();
    f[5] = &number;
    let mut position = format!("position fen {}", f.join(" "));
    if !p.moves.is_empty() {
        position += &format!(" moves {}", p.moves);
    }
    let go = match (p.depth, p.movetime) {
        (Some(d), _) => format!("go depth {}", d.clamp(1, 64)),
        (_, Some(t)) => format!("go movetime {}", t.clamp(50, 600_000)),
        _ => "go infinite".into(),
    };
    Some((position, go))
}

pub async fn analyze(
    State(state): State<super::AppState>,
    Query(params): Query<Params>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, StatusCode> {
    let (position, go) = commands(&params).ok_or(StatusCode::BAD_REQUEST)?;
    let analyzer = state.analyzer.clone();
    let id = analyzer.latest.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let mut engine = analyzer.engine.lock().await;
        if analyzer.latest.load(Ordering::SeqCst) != id || tx.is_closed() {
            return; // superseded while waiting for the previous search to stop
        }
        if let Err(e) = run(&mut engine, &analyzer, id, &position, &go, &tx).await {
            let _ = tx.send(format!("error {e}"));
        }
    });
    let events = stream::unfold(rx, |mut rx| async {
        rx.recv().await.map(|line| (Ok(Event::default().data(line)), rx))
    });
    Ok(Sse::new(events))
}

async fn run(
    engine: &mut UciProcess,
    analyzer: &Analyzer,
    id: u64,
    position: &str,
    go: &str,
    tx: &mpsc::UnboundedSender<String>,
) -> anyhow::Result<()> {
    engine.send(position).await?;
    engine.send(go).await?;
    let mut stopped = false;
    loop {
        if !stopped && (tx.is_closed() || analyzer.latest.load(Ordering::SeqCst) != id) {
            engine.send("stop").await?;
            stopped = true;
        }
        if let Some(line) = engine.read_line_timeout(Duration::from_millis(50)).await? {
            let done = line.starts_with("bestmove");
            if !stopped {
                let _ = tx.send(line);
            }
            if done {
                return Ok(());
            }
        }
    }
}
