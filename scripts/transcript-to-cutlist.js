#!/usr/bin/env node
/**
 * transcript-to-cutlist.js
 *
 * 「波形ベースの無音（silences.json）」と「transcript のフィラー」をマージして
 * 最終カットリスト（cutlist.json）とマーカー（markers.csv / markers_review.csv）を出力する。
 *
 * 【役割分担（厳守）】
 *   - 無音カット  = silences.json（ffmpeg silencedetect の結果。detect-silence.js が生成）
 *                   ※ transcript の word 間ギャップは無音ではない（実音声が混ざる）ので使わない
 *   - フィラーカット = transcript の3段OR（disfluencyタグ / テキスト一致 / text空の安全網）
 *   - 例外（笑い/驚きの反応）= 反応の発話音声は audible なので波形の無音区間には入らず
 *                   自動的に残る。反応の「直前の無音」は通常どおりカットする（保留しない）。
 *                   ＝無音そのものは常にカット対象。前後テキストは大きな無音の記録用にのみ使う
 *
 * 【対象外（次フェーズ）】言い直しカット（7型の意味判断）
 *
 * 前提: 先に `node scripts/detect-silence.js <案件ディレクトリ>` で silences.json を作ること。
 *
 * 使い方:
 *   node scripts/transcript-to-cutlist.js <プロジェクトディレクトリ | transcript.json のパス>
 */

const fs = require("fs");
const path = require("path");

// ---- 判定パラメータ ------------------------------------------------------

const LONG_SILENCE = 3.0; // 秒。これを超える無音はカットしつつオレンジマーカーで記録

// 既知フィラー語（実データ検証済み。text 一致で判定）
const FILLER_WORDS = new Set([
  "えー", "えーと", "えっと", "あのー", "あの", "まあ", "まぁ",
  "なんか", "ええ", "うーん", "んー",
]);

// 無音区間の前後どれくらいの単語まで見るか（大きな無音の記録コメント用）（秒）
const NEIGHBOR_LOOKUP_TOLERANCE = 0.3;

// ---- ユーティリティ ------------------------------------------------------

const round3 = (n) => Math.round(n * 1000) / 1000;
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

function stripText(text) {
  return (text || "").replace(
    /^[\s　。、．，！？!?「」『』（）()・…]+|[\s　。、．，！？!?「」『』（）()・…]+$/g,
    ""
  );
}
function csvField(s) {
  const v = String(s == null ? "" : s);
  if (/[",\r\n]/.test(v)) return '"' + v.replace(/"/g, '""') + '"';
  return v;
}

// ---- 入力パスの解決 ------------------------------------------------------

function resolveDir(arg) {
  if (!arg) {
    console.error("使い方: node scripts/transcript-to-cutlist.js <プロジェクトディレクトリ | transcript.json>");
    process.exit(1);
  }
  const p = path.resolve(arg);
  if (!fs.existsSync(p)) {
    console.error(`入力が見つかりません: ${p}`);
    process.exit(1);
  }
  return fs.statSync(p).isDirectory() ? p : path.dirname(p);
}

/** ディレクトリから transcript の JSON を探す（生成物は除外） */
function findTranscript(dir) {
  const EXCLUDE = new Set(["cutlist.json", "markers.json", "media.json", "silences.json", "speakers.json"]);
  const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".json") && !EXCLUDE.has(f));
  const pref = files.find((f) => f === "transcript.json") || files[0];
  if (!pref) {
    console.error(`${dir} に transcript JSON が見つかりません。`);
    process.exit(1);
  }
  return path.join(dir, pref);
}

// ---- 話者マッピング（speakers.json） -------------------------------------

function loadSpeakerContext(dir, transcriptNames) {
  const p = path.join(dir, "speakers.json");
  let map = {};
  let present = false;
  if (fs.existsSync(p)) {
    try {
      map = JSON.parse(fs.readFileSync(p, "utf8"));
      present = true;
    } catch (e) {
      console.error(`speakers.json の読み込みに失敗しました: ${e.message}`);
      process.exit(1);
    }
  }
  const cache = {};
  const resolve = (id) => {
    if (cache[id] !== undefined) return cache[id];
    let cur = id;
    const seen = new Set();
    while (map[cur] && map[cur].merge_into && !seen.has(cur)) {
      seen.add(cur);
      cur = map[cur].merge_into;
    }
    cache[id] = cur;
    return cur;
  };
  const label = (id) => {
    const rid = resolve(id);
    const e = map[rid];
    if (e && e.name) return e.name;
    return transcriptNames[rid] || transcriptNames[id] || id || "不明";
  };
  return { map, present, resolve, label };
}

// ---- 単語の平坦化 --------------------------------------------------------

function flattenWords(doc) {
  const words = [];
  for (const seg of doc.segments || []) {
    const speaker = seg.speaker;
    for (const w of seg.words || []) {
      words.push({
        text: w.text != null ? w.text : "",
        start: w.start,
        duration: w.duration || 0,
        end: w.start + (w.duration || 0),
        tags: Array.isArray(w.tags) ? w.tags : [],
        speaker,
      });
    }
  }
  words.sort((a, b) => a.start - b.start || a.end - b.end);
  return words;
}

/** 無音区間 [s,e] の直前・直後の単語を返す（例外シグナル判定用） */
function neighborWords(words, s, e) {
  const tol = NEIGHBOR_LOOKUP_TOLERANCE;
  let prev = null;
  let next = null;
  for (const w of words) {
    if (w.end <= s + tol) prev = w; // s の手前で終わる最後の単語
    if (next == null && w.start >= e - tol) next = w; // e の後で始まる最初の単語
  }
  return { prev, next };
}

// ---- メイン処理 ----------------------------------------------------------

function build(doc, silencesDoc, sourceName, spkCtx) {
  const words = flattenWords(doc);
  const label = spkCtx.label;

  const rawCuts = [];
  const markers = []; // 全マーカー（markers.csv）
  const reviewMarkers = []; // 目視検証用（markers_review.csv）：大きなカット＋保留

  let fillerCount = 0;
  let fillerSeconds = 0;
  let silenceCount = 0;
  let silenceSeconds = 0;
  let longSilenceCount = 0;
  let holdCount = 0; // 例外で保留した無音の数

  // --- 1. フィラーカット（transcript の3段OR） ---
  for (const w of words) {
    if (w.tags.includes("disfluency")) {
      rawCuts.push({ start: w.start, end: w.end, type: "filler", reason: "disfluency tag", text: w.text });
      fillerCount++;
      fillerSeconds += w.duration;
      continue;
    }
    const stripped = stripText(w.text);
    if (stripped !== "" && FILLER_WORDS.has(stripped)) {
      rawCuts.push({ start: w.start, end: w.end, type: "filler", reason: `filler word: ${stripped}`, text: w.text });
      fillerCount++;
      fillerSeconds += w.duration;
      continue;
    }
    if (stripped === "" && w.duration > 0) {
      const m = {
        seconds: round3(w.start),
        color: "YELLOW",
        name: "フィラー保留（中身不明）",
        comment: `text空・duration=${round3(w.duration)}s・disfluencyタグ無し。何の音声か不明のためカットせず保留（${label(w.speaker)}）`,
      };
      markers.push(m);
      reviewMarkers.push(m);
    }
  }

  // --- 2. 無音カット（silences.json をそのまま使用） ---
  const silences = (silencesDoc.silences || []).slice().sort((a, b) => a.start - b.start);
  for (const sil of silences) {
    const s = sil.start;
    const e = sil.end;
    const dur = sil.duration != null ? sil.duration : e - s;

    // 反応語（笑い/驚き）そのものは音声なので silence 区間には入らず自動的に残る。
    // 無音そのものは常にカットする（反応の直前の無音も切る＝保留しない）。
    // 前後テキストは「大きな無音」の記録コメント用にのみ引く。
    const { prev, next } = neighborWords(words, s, e);
    const ctx = `前:「${prev ? prev.text : "—"}」/後:「${next ? next.text : "—"}」`;
    const spk = prev ? label(prev.speaker) : next ? label(next.speaker) : "?";

    // カットする
    rawCuts.push({ start: s, end: e, type: "silence", reason: `silence ${round3(dur)}s (${silencesDoc.params ? silencesDoc.params.noise_db : "?"}dB)`, text: "" });
    silenceCount++;
    silenceSeconds += dur;

    // 3秒超はカットしつつオレンジで記録（後から人間が検証できるように）
    if (dur > LONG_SILENCE) {
      longSilenceCount++;
      const m = {
        seconds: round3(s),
        color: "ORANGE",
        name: `${round3(dur)}sec無音カット`,
        comment: `${round3(dur)}秒の無音をカット。本当に切ってよいか要確認。${ctx}（${spk}）`,
      };
      markers.push(m);
      reviewMarkers.push(m);
    }
  }

  // --- 3. cuts を start 昇順にソートし、重複・隣接を結合 ---
  rawCuts.sort((x, y) => x.start - y.start || x.end - y.end);
  const merged = [];
  const EPS = 1e-6;
  for (const c of rawCuts) {
    const last = merged[merged.length - 1];
    if (last && c.start <= last.end + EPS) {
      last.end = Math.max(last.end, c.end);
      last._types.add(c.type);
      last._reasons.push(c.reason);
      if (c.text) last._texts.push(c.text);
    } else {
      merged.push({
        start: c.start,
        end: c.end,
        _types: new Set([c.type]),
        _reasons: [c.reason],
        _texts: c.text ? [c.text] : [],
      });
    }
  }
  const cuts = merged.map((m) => ({
    start: round3(m.start),
    end: round3(m.end),
    type: [...m._types].join("+"),
    reason: m._reasons.join("; "),
    text: m._texts.join(""),
  }));
  const totalCutSeconds = round3(sum(merged.map((m) => m.end - m.start)));

  markers.sort((x, y) => x.seconds - y.seconds);
  reviewMarkers.sort((x, y) => x.seconds - y.seconds);

  const videoSeconds =
    silencesDoc.video_seconds ||
    (words.length ? round3(Math.max(...words.map((w) => w.end))) : 0);

  const cutlist = {
    source: sourceName,
    silence_source: silencesDoc.source || null,
    generated_at: new Date().toISOString(),
    stats: {
      filler: fillerCount,
      filler_seconds: round3(fillerSeconds),
      silence: silenceCount,
      silence_seconds: round3(silenceSeconds),
      total_cut_seconds: totalCutSeconds,
      video_seconds: videoSeconds,
      estimated_result_seconds: round3(videoSeconds - totalCutSeconds),
      markers: markers.length,
      hold_yellow: holdCount,
      long_silence_over_3s: longSilenceCount,
    },
    cuts,
  };

  return { cutlist, markers, reviewMarkers };
}

function writeMarkersCsv(markers) {
  const lines = ["seconds,color,name,comment"];
  for (const m of markers) {
    lines.push([csvField(m.seconds), csvField(m.color), csvField(m.name), csvField(m.comment)].join(","));
  }
  return lines.join("\n") + "\n";
}

// ---- 実行 ----------------------------------------------------------------

function main() {
  const dir = resolveDir(process.argv[2]);

  const silencesPath = path.join(dir, "silences.json");
  if (!fs.existsSync(silencesPath)) {
    console.error(`❌ silences.json がありません: ${silencesPath}`);
    console.error("   先に無音検出を実行してください: node scripts/detect-silence.js " + dir);
    process.exit(1);
  }
  const silencesDoc = JSON.parse(fs.readFileSync(silencesPath, "utf8"));

  const transcriptPath = findTranscript(dir);
  const sourceName = path.basename(transcriptPath);
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(transcriptPath, "utf8"));
  } catch (e) {
    console.error(`transcript の読み込みに失敗: ${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(doc.segments)) {
    console.error("transcript JSON に segments 配列がありません。");
    process.exit(1);
  }

  const transcriptNames = {};
  for (const s of doc.speakers || []) transcriptNames[s.id] = s.name;
  const spkCtx = loadSpeakerContext(dir, transcriptNames);
  if (!spkCtx.present) {
    console.warn("⚠️  speakers.json が見つかりません。話者IDのまま処理します（話者色分けは未対応）。");
  }

  const { cutlist, markers, reviewMarkers } = build(doc, silencesDoc, sourceName, spkCtx);

  fs.writeFileSync(path.join(dir, "cutlist.json"), JSON.stringify(cutlist, null, 2) + "\n");
  fs.writeFileSync(path.join(dir, "markers.csv"), writeMarkersCsv(markers));
  fs.writeFileSync(path.join(dir, "markers_review.csv"), writeMarkersCsv(reviewMarkers));

  const byColor = (arr) =>
    arr.reduce((acc, m) => ((acc[m.color] = (acc[m.color] || 0) + 1), acc), {});
  const st = cutlist.stats;
  const fmtMin = (sec) => `${Math.floor(sec / 60)}分${String(Math.round(sec % 60)).padStart(2, "0")}秒`;

  console.log("=== transcript-to-cutlist（波形無音 + transcriptフィラー） ===");
  console.log(`transcript: ${transcriptPath}`);
  console.log(`silences  : ${silencesPath}（${silencesDoc.params ? silencesDoc.params.noise_db + "dB" : "?"}、${silencesDoc.count}区間）`);
  console.log(`speakers.json: ${spkCtx.present ? "あり" : "なし（警告）"}`);
  console.log("");
  console.log(`無音カット   : ${st.silence} 件 / ${st.silence_seconds} 秒`);
  console.log(`フィラーカット: ${st.filler} 件 / ${st.filler_seconds} 秒`);
  console.log(`合計カット   : ${cutlist.cuts.length} 区間 / ${st.total_cut_seconds} 秒（重複結合後）`);
  console.log(`元尺 → 想定尺: ${fmtMin(st.video_seconds)} → ${fmtMin(st.estimated_result_seconds)}（-${st.total_cut_seconds}秒 / ${((st.total_cut_seconds / st.video_seconds) * 100).toFixed(1)}%）`);
  console.log(`マーカー(全) : ${markers.length} 件`, byColor(markers));
  console.log(`マーカー(検証): ${reviewMarkers.length} 件`, byColor(reviewMarkers));
  console.log("");
  console.log(`★ 保留（黄・カットせず人間判断）: ${st.hold_yellow} 件`);
  if (st.hold_yellow > st.silence * 0.15) {
    console.log("   ⚠️ 保留が無音カットの15%超。例外語彙が過剰にヒットしている可能性。要確認。");
  } else {
    console.log("   （過剰ではありません）");
  }
  console.log(`  3秒超の無音（オレンジ記録）: ${st.long_silence_over_3s} 件`);
  console.log("");
  console.log("※ カットの適用はまだしません。数字を見て判断してください。");
}

main();
