import { Chess, type Square } from "chess.js";
import { Chessground } from "chessground";
import type { Key } from "chessground/types";
import "chessground/assets/chessground.base.css";
import "chessground/assets/chessground.brown.css";
import "chessground/assets/chessground.cburnett.css";
import "./analysis.css";

const API = "http://127.0.0.1:8787/api/analyze";
/** Evaluation from White's side. Mates map to +/-10000 for the bar and graph. */
type Score = { cp: number; text: string; best?: string; brilliant?: string };
type Node = { fen: string; uci: string; san: string; parent?: Node; kids: Node[]; score?: Score; label?: Label; book?: boolean; only?: boolean; reviewed?: boolean };
type Label = "brilliant" | "great" | "best" | "excellent" | "good" | "book" | "forced" | "inaccuracy" | "mistake" | "blunder" | "miss";
const badge = (label: Label) => `${import.meta.env.BASE_URL}badges/${label}.svg`;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const node = (fen: string): Node => ({ fen, uci: "", san: "", kids: [] });
let root = node(new Chess().fen());
let current = root;
let headers: Record<string, string> = {};
let source: EventSource | undefined;
let paused = false;
let reviewing = false;

const ground = Chessground($("board"), {
  movable: { free: false, color: "both", events: { after: (from, to) => play(from + to + $<HTMLSelectElement>("promo").value) } },
  animation: { duration: 150 },
});

const path = (n: Node): Node[] => (n.parent ? [...path(n.parent), n] : [n]);
const mainLine = () => { const line = [root]; while (line.at(-1)!.kids[0]) line.push(line.at(-1)!.kids[0]); return line; };

/** Adds (or re-enters) a child. Returns undefined for an illegal move. */
function add(parent: Node, uci: string): Node | undefined {
  const chess = new Chess(parent.fen);
  try {
    const m = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    const full = m.from + m.to + (m.promotion ?? "");
    let kid = parent.kids.find(k => k.uci === full);
    if (!kid) parent.kids.push((kid = { fen: chess.fen(), uci: full, san: m.san, parent, kids: [] }));
    return kid;
  } catch { return undefined; }
}

function play(uci: string) {
  show(add(current, uci) ?? current);
}

function show(n: Node) {
  reviewing = false;
  current = n;
  const chess = new Chess(n.fen);
  const dests = new Map<Key, Key[]>();
  for (const m of chess.moves({ verbose: true })) dests.set(m.from, [...(dests.get(m.from) ?? []), m.to]);
  const turnColor = chess.turn() === "w" ? "white" : "black";
  ground.set({ fen: n.fen, turnColor, check: chess.isCheck() ? turnColor : false,
    lastMove: n.uci ? [n.uci.slice(0, 2) as Square, n.uci.slice(2, 4) as Square] : [], movable: { dests } });
  drawShapes();
  $<HTMLInputElement>("fen").value = n.fen;
  drawMoves();
  drawScore(n.score);
  $("stats").textContent = "";
  $("pv").textContent = "";
  analyze();
}

/** Badges a move during ordinary browsing, once both positions around it are evaluated. */
function labelLive(n: Node) {
  if (reviewing || n.reviewed || !n.parent?.score || !n.score) return;
  const label = classify(n);
  if (label === n.label) return;
  n.label = label;
  drawMoves();
}

/** Score of a finished position, which needs no search. */
function terminal(fen: string): Score | undefined {
  const c = new Chess(fen);
  if (c.isCheckmate()) return c.turn() === "w" ? { cp: -10000, text: "0-1" } : { cp: 10000, text: "1-0" };
  if (c.isStalemate() || c.isInsufficientMaterial() || c.isDrawByFiftyMoves()) return { cp: 0, text: "Draw" };
}

/** Runs one search. Closing the stream makes the server stop the engine. */
function search(n: Node, limit: string, done?: () => void) {
  source?.close();
  const end = terminal(n.fen);
  if (end) {
    n.score = end;
    labelLive(n);
    if (n === current) { drawScore(end); drawShapes(); }
    drawGraph();
    $("status").textContent = "Game over in this position";
    if (done) setTimeout(done);
    return;
  }
  const line = path(n);
  const query = new URLSearchParams({ fen: root.fen, moves: line.slice(1).map(x => x.uci).join(" ") });
  const es = (source = new EventSource(`${API}?${query}&${limit}`));
  $("status").textContent = "Analyzing";
  es.onmessage = ({ data }: MessageEvent<string>) => {
    const words = data.split(" ");
    const value = (key: string) => { const i = words.indexOf(key); return i < 0 ? undefined : words[i + 1]; };
    if (words[0] === "info" && words[1] === "depth") {
      const sign = n.fen.split(" ")[1] === "w" ? 1 : -1;
      const mate = value("mate"), cp = value("cp");
      const pv = words.slice(words.indexOf("pv") + 1);
      const white = sign * Number(mate ?? cp);
      n.score = mate !== undefined
        ? { cp: Math.sign(white) * 10000, text: `${white < 0 ? "-" : ""}M${Math.abs(white)}`, best: pv[0] }
        : { cp: white, text: (white > 0 ? "+" : "") + (white / 100).toFixed(2), best: pv[0] };
      if (n !== current) return;
      if (Number(value("depth")) >= 10) labelLive(n);
      drawScore(n.score);
      $("stats").textContent = `Depth ${value("depth")}, ${Number(value("nodes")).toLocaleString()} nodes, ${Number(value("nps") ?? 0).toLocaleString()} nodes/s`;
      const chess = new Chess(n.fen);
      const sans: string[] = [];
      try { for (const u of pv) sans.push(chess.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] }).san); } catch { /* show the legal prefix */ }
      $("pv").textContent = sans.length ? `Best ${sans[0]}. Line: ${sans.join(" ")}` : "";
      drawShapes(pv[0]);
    } else if (data.startsWith("info string brilliant move ")) {
      if (n.score) n.score.brilliant = words[4];
    } else if (words[0] === "bestmove") {
      es.close();
      $("status").textContent = "Search finished";
      drawGraph();
      done?.();
    } else if (words[0] === "error") fail(data);
  };
  es.onerror = () => fail("Analysis stream closed. Check the backend is running (cargo run --release) and no other tab is analyzing.");
  function fail(message: string) { es.close(); reviewing = false; $("status").textContent = message; }
}

function analyze() {
  $("toggle").textContent = paused ? "Start analysis" : "Stop analysis";
  if (paused) { source?.close(); $("status").textContent = "Analysis stopped"; }
  else search(current, $<HTMLSelectElement>("limit").value);
}

/** Best-move arrow, plus the badge of the move that led here. */
function drawShapes(best?: string) {
  const shapes: Parameters<typeof ground.setAutoShapes>[0] = [];
  if (best) shapes.push({ orig: best.slice(0, 2) as Key, dest: best.slice(2, 4) as Key, brush: "paleBlue" });
  if (current.label) shapes.push({ orig: current.uci.slice(2, 4) as Key,
    customSvg: { html: `<image href="${badge(current.label)}" x="58" y="-8" width="50" height="50"/>` } });
  ground.setAutoShapes(shapes);
}

/** A quick side search for the review: resolves with the engine's move and whether it was from the book. */
function probe(n: Node, extra: Record<string, string>) {
  source?.close();
  const moves = path(n).slice(1).map(x => x.uci).join(" ");
  return new Promise<{ best: string; book: boolean; cp: number }>(resolve => {
    const es = (source = new EventSource(`${API}?${new URLSearchParams({ fen: root.fen, moves, ...extra })}`));
    let book = false, cp = 0;
    es.onmessage = ({ data }: MessageEvent<string>) => {
      if (data === "info string Opening book hit") book = true;
      const score = data.match(/^info depth .* score (cp|mate) (-?\d+)/);
      if (score) cp = score[1] === "cp" ? Number(score[2]) : Math.sign(Number(score[2])) * 10000;
      if (data.startsWith("bestmove")) { es.close(); resolve({ best: data.split(" ")[1], book, cp }); }
    };
    es.onerror = () => { es.close(); reviewing = false; $("status").textContent = "Review stopped: lost the backend"; };
  });
}

/**
 * Great, for the engine's best move: it changes the likely outcome, or every alternative
 * gives up at least 20 points of winning chance. Recaptures and obvious captures do not count.
 */
async function isGreat(n: Node, played: Node) {
  const moves = new Chess(n.fen).moves({ verbose: true });
  if (moves.length < 2 || (n.san.includes("x") && played.uci.slice(2, 4) === n.uci.slice(2, 4))) return false;
  // Taking an undefended piece, or one worth more than the capturer, is easy to see.
  const after = new Chess(n.fen);
  const m = after.move(played.san);
  const worth = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 100 };
  if (m.captured && (worth[m.captured] > worth[m.piece] || !after.isAttacked(m.to, after.turn()))) return false;
  // Critical to the outcome: losing became equal, or equal became winning, since before the opponent's move.
  if (n.parent?.score && n.score) {
    const sign = n.fen.split(" ")[1] === "w" ? 1 : -1;
    const band = (cp: number) => { const w = winChance(sign * cp); return w < 0.35 ? 0 : w <= 0.65 ? 1 : 2; };
    if (band(n.score.cp) > band(n.parent.score.cp)) return true;
  }
  /** The mover's winning chance after a move. */
  const value = async (uci: string) => {
    const child = add({ ...n, kids: [], parent: n.parent }, uci)!;
    child.parent = n;
    const end = terminal(child.fen);
    if (end) return end.cp === 0 ? 0.5 : 1;
    return 1 - winChance((await probe(child, { depth: "10" })).cp);
  };
  const needed = (await value(played.uci)) - 0.2;
  for (const m of moves) {
    const uci = m.from + m.to + (m.promotion ?? "");
    if (!reviewing || (uci !== played.uci && (await value(uci)) > needed)) return false;
  }
  return true;
}

/** Searches each main-line position in turn: the chosen limit, or 1 s if unlimited. */
function analyzeGame() {
  const line = mainLine();
  for (const n of line) { n.label = undefined; n.score = undefined; n.book = n.only = n.reviewed = false; }
  show(root);
  source?.close();
  reviewing = true;
  const step = async (i: number) => {
    if (!reviewing) return;
    if (i === line.length) { for (const n of line.slice(1)) { n.label = classify(n); n.reviewed = true; } reviewing = false; show(root); $("status").textContent = "Game analysis complete"; return; }
    $("status").textContent = `Analyzing game: position ${i + 1} of ${line.length}`;
    const n = line[i], played = line[i + 1];
    if (played && !terminal(n.fen)) {
      // The book picks one of its moves at random, so ask a few times.
      for (let k = 0; k < 8 && reviewing && Number(n.fen.split(" ")[5]) <= 15; k++) {
        const hit = await probe(n, { movetime: "50", book: "true" });
        if (!hit.book) break;
        if (hit.best === played.uci) { played.book = true; break; }
      }
      if (!reviewing) return;
    }
    search(n, $<HTMLSelectElement>("limit").value || "movetime=1000", async () => {
      if (played && n.score?.best === played.uci) played.only = await isGreat(n, played);
      if (!reviewing) return;
      drawMoves();
      step(i + 1);
    });
  };
  step(0);
}

const winChance = (cp: number) => 1 / (1 + Math.exp(-0.00368208 * cp));
/** Label for a reviewed move, from the engine's evaluations before and after it. */
function classify(n: Node): Label | undefined {
  const parent = n.parent!, before = parent.score, after = n.score;
  if (n.book) return "book";
  if (new Chess(parent.fen).moves().length === 1) return "forced";
  if (!before || !after) return;
  const sign = parent.fen.split(" ")[1] === "w" ? 1 : -1;
  const had = winChance(sign * before.cp), has = winChance(sign * after.cp);
  if (before.best === n.uci) {
    if (before.brilliant === n.uci) return "brilliant";
    return n.only ? "great" : "best";
  }
  const loss = had - has;
  if (loss >= 0.1 && had >= 0.8 && has > 0.35 && has < 0.65) return "miss";
  return loss >= 0.3 ? "blunder" : loss >= 0.2 ? "mistake" : loss >= 0.1 ? "inaccuracy" : loss >= 0.02 ? "good" : "excellent";
}

function drawMoves() {
  const box = $("moves");
  box.textContent = "";
  const button = (n: Node, forceNumber: boolean) => {
    const [, turn, , , , num] = n.parent!.fen.split(" ");
    const b = document.createElement("button");
    b.textContent = (turn === "w" ? `${num}. ` : forceNumber ? `${num}... ` : "") + n.san;
    if (n.label) {
      const img = Object.assign(document.createElement("img"), { src: badge(n.label), alt: n.label, width: 18, height: 18 });
      b.title = n.label;
      b.append(img);
    }
    if (n === current) b.className = "on";
    b.onclick = () => show(n);
    return b;
  };
  const walk = (from: Node, into: HTMLElement, fresh: boolean) => {
    const [main, ...others] = from.kids;
    if (!main) return;
    into.append(button(main, fresh), " ");
    for (const alt of others) {
      const span = document.createElement("span");
      span.className = "var";
      span.append(" (", button(alt, true));
      walk(alt, span, false);
      span.append(") ");
      into.append(span);
    }
    walk(main, into, others.length > 0);
  };
  walk(root, box, true);
  box.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  drawGraph();
}

function drawScore(s?: Score) {
  $("score").textContent = s?.text ?? "...";
  ($("bar").firstElementChild as HTMLElement).style.height = `${100 * winChance(s?.cp ?? 0)}%`;
}

/** The line through the current move, continued along its main moves. */
function graphLine() { const line = path(current); while (line.at(-1)!.kids[0]) line.push(line.at(-1)!.kids[0]); return line; }
function drawGraph() {
  const line = graphLine(), step = 600 / Math.max(line.length - 1, 1);
  const y = (n: Node) => (100 - 100 * winChance(n.score!.cp)).toFixed(1);
  const points = line.map((n, i) => (n.score ? `${i * step},${y(n)}` : "")).filter(Boolean).join(" ");
  const x = line.indexOf(current) * step;
  $("graph").innerHTML = `<line x1="0" y1="50" x2="600" y2="50" stroke="var(--line)"/><line x1="${x}" y1="0" x2="${x}" y2="100" stroke="var(--dim)"/><polyline points="${points}" fill="none" stroke="var(--accent)" stroke-width="2" vector-effect="non-scaling-stroke"/>`;
}
$("graph").onclick = e => {
  const box = $("graph").getBoundingClientRect(), line = graphLine();
  show(line[Math.round(((e.clientX - box.left) / box.width) * (line.length - 1))]);
};

function loadPgn(text: string) {
  try {
    const game = new Chess();
    game.loadPgn(text);
    const moves = game.history({ verbose: true });
    headers = game.getHeaders() as Record<string, string>;
    root = node(moves[0]?.before ?? game.fen());
    let n = root;
    for (const m of moves) n = add(n, m.from + m.to + (m.promotion ?? ""))!;
    show(root);
  } catch (e) { $("status").textContent = `PGN not loaded: ${(e as Error).message}`; }
}

$("load").onclick = () => {
  try {
    const fen = new Chess($<HTMLInputElement>("fen").value.trim()).fen();
    root = node(fen); headers = {}; show(root);
  } catch (e) { $("status").textContent = (e as Error).message; }
};
$("copy").onclick = () => navigator.clipboard.writeText(current.fen);
$("import").onclick = () => loadPgn($<HTMLTextAreaElement>("pgn").value);
$<HTMLInputElement>("file").onchange = async e => {
  const file = (e.target as HTMLInputElement).files?.[0];
  if (file) loadPgn(($<HTMLTextAreaElement>("pgn").value = await file.text()));
};
/** Exports the line through the current move. */
$("export").onclick = () => {
  const game = new Chess(root.fen);
  for (const n of graphLine().slice(1)) game.move(n.san);
  for (const [k, v] of Object.entries(headers)) if (k !== "FEN" && k !== "SetUp") game.setHeader(k, v);
  $<HTMLTextAreaElement>("pgn").value = game.pgn();
};

const go: Record<string, () => void> = {
  start: () => show(root),
  prev: () => show(current.parent ?? current),
  next: () => show(current.kids[0] ?? current),
  end: () => show(graphLine().at(-1)!),
};
document.querySelectorAll<HTMLElement>("[data-go]").forEach(b => (b.onclick = () => go[b.dataset.go!]()));
const flip = () => { ground.toggleOrientation(); $("bar").classList.toggle("flip"); };
const toggle = () => { paused = !paused; reviewing = false; analyze(); };
$("flip").onclick = flip;
$("toggle").onclick = toggle;
$("limit").onchange = () => { paused = false; reviewing = false; analyze(); };
$("game").onclick = () => { paused = false; $("toggle").textContent = "Stop analysis"; analyzeGame(); };
$("theme").onclick = () => {
  const root = document.documentElement;
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
};
document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
addEventListener("keydown", e => {
  if ((e.target as HTMLElement).matches("input,textarea,select,button")) return;
  const action = { ArrowLeft: go.prev, ArrowRight: go.next, Home: go.start, End: go.end, f: flip, " ": toggle }[e.key];
  if (action) { e.preventDefault(); action(); }
});
addEventListener("pagehide", () => source?.close());
show(root);
