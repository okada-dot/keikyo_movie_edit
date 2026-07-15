#!/usr/bin/env node
/**
 * detect-silence.js
 *
 * 無音カットは「音声波形のみ」で判定する（transcript は一切使わない）。
 * ffmpeg の silencedetect フィルタで、元動画（または抽出音声）から無音区間を直接検出する。
 *
 * 【設計思想】
 *   - 「無音か」は音の問題であり、言葉の問題ではない
 *   - transcript の word 間ギャップは「認識単位の区切り」であって「無音」ではない
 *     （文字起こしが認識できなかった実音声＝例:「チャットGPTの」の GPT がギャップとして
 *       計上され、実音声を切る事故になりかけた）
 *   - 波形で判定すれば、この問題は「検出して救う」のではなく原理的に起きない
 *
 * 【役割分担】
 *   - 音声波形（このスクリプト）→ 無音カット。これのみ
 *   - transcript → フィラー / 言い直し / テロップ。言葉の意味が必要な作業のみ
 *
 * 出力: projects/<案件>/silences.json
 *   { source, generated_at, params:{noise_db,min_dur}, count, total_seconds, silences:[{start,end,duration}] }
 *
 * 使い方:
 *   node scripts/detect-silence.js <プロジェクトディレクトリ | 動画/音声のパス>
 *       [--noise -40] [--min 0.5] [--no-sweep]
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

// ---- 調整可能な定数（★実データで調整する） -------------------------------

// ⚠️ ノイズフロアは録音ごとに異なる。_sample は環境音が高く、-40dB以下は無音0件だった。
//    -30dB を既定にするが、録音ごとにスイープで確認して調整すること。
const SILENCE_NOISE_DB = -30; // 無音とみなす音量閾値(dB)。実データで調整
const SILENCE_MIN_DUR = 0.5; // 無音とみなす最小継続時間(秒)。編集フローの規定
// スイープは「使える範囲(-25〜-35)」＋「厳しめ(-40,-45)」を含める。
// 厳しめで0件なら＝ノイズフロアが高い、という異常を検知するため。
const SWEEP_THRESHOLDS = [-25, -30, -35, -40, -45];

// 音声抽出設定（レベル検出用途。モノラル低レートで十分・高速）
const AUDIO_RATE = 16000;

// ---- 引数パース ----------------------------------------------------------

function parseArgs(argv) {
  // noise は「明示指定されたか」を区別するため既定 null（後で media.json → 定数の順に解決）
  const args = { _: [], noise: null, min: SILENCE_MIN_DUR, sweep: true };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--noise") args.noise = Number(argv[++i]);
    else if (a === "--min") args.min = Number(argv[++i]);
    else if (a === "--no-sweep") args.sweep = false;
    else args._.push(a);
  }
  return args;
}

// ---- ffmpeg / ffprobe の発見（Homebrew 非依存・~/bin 配置に対応） ---------

let FFMPEG = "ffmpeg";
let FFPROBE = null; // 無くても動く（尺は ffmpeg から取得）

/** name のバイナリを PATH → 環境変数 → ~/bin → 定番パス の順で探す */
function findBin(name) {
  const candidates = [];
  const env = process.env[name.toUpperCase() + "_BIN"];
  if (env) candidates.push(env);
  candidates.push(name); // PATH
  candidates.push(path.join(os.homedir(), "bin", name));
  candidates.push(`/usr/local/bin/${name}`);
  candidates.push(`/opt/homebrew/bin/${name}`);
  for (const c of candidates) {
    const r = spawnSync(c, ["-version"], { stdio: "ignore" });
    if (!r.error && r.status === 0) return c;
  }
  return null;
}

function resolveBins() {
  FFMPEG = findBin("ffmpeg");
  if (!FFMPEG) {
    console.error("❌ ffmpeg が見つかりません（PATH / ~/bin / /usr/local/bin を確認）。");
    console.error("   環境変数 FFMPEG_BIN でパスを指定することもできます。");
    process.exit(1);
  }
  FFPROBE = findBin("ffprobe"); // 任意
  console.log(`ffmpeg : ${FFMPEG}`);
  console.log(`ffprobe: ${FFPROBE || "（無し → 尺は ffmpeg から取得）"}`);
}

// ---- メディアパスの解決 --------------------------------------------------

const MEDIA_EXT = [".mp4", ".mov", ".m4v", ".mkv", ".wav", ".m4a", ".mp3", ".aac", ".flac"];

/**
 * 入力の解決順:
 *   1) 動画/音声ファイルが直接指定された → それ
 *   2) ディレクトリ → media.json の {"video": "..."} を優先
 *   3) ディレクトリ内の最初のメディアファイルを自動検出
 */
function resolveMedia(arg) {
  if (!arg) {
    console.error("使い方: node scripts/detect-silence.js <プロジェクトディレクトリ | 動画/音声パス> [--noise -40] [--min 0.5]");
    process.exit(1);
  }
  const p = path.resolve(arg);
  if (!fs.existsSync(p)) {
    console.error(`入力が見つかりません: ${p}`);
    process.exit(1);
  }
  if (fs.statSync(p).isFile()) {
    return { media: p, dir: path.dirname(p), cfg: {} };
  }
  // ディレクトリ
  let cfg = {};
  const cfgPath = path.join(p, "media.json");
  if (fs.existsSync(cfgPath)) {
    try {
      cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    } catch (e) {
      console.error(`media.json の読み込みに失敗: ${e.message}`);
      process.exit(1);
    }
    if (cfg.video) {
      const mv = path.isAbsolute(cfg.video) ? cfg.video : path.join(p, cfg.video);
      if (!fs.existsSync(mv)) {
        console.error(`media.json の video が見つかりません: ${mv}`);
        process.exit(1);
      }
      return { media: mv, dir: p, cfg };
    }
  }
  const found = fs
    .readdirSync(p)
    .filter((f) => MEDIA_EXT.includes(path.extname(f).toLowerCase()))
    .sort();
  if (found.length === 0) {
    console.error(`❌ ${p} に動画/音声が見つかりません。`);
    console.error("   元動画をこのディレクトリに置くか、media.json で指定してください:");
    console.error('   { "video": "ファイル名.mp4", "silence_noise_db": -30 }');
    process.exit(1);
  }
  if (found.length > 1) {
    console.warn(`⚠️  複数のメディアが見つかりました。先頭を使用: ${found[0]}`);
    console.warn(`   別のを使うには media.json で指定してください。`);
  }
  return { media: path.join(p, found[0]), dir: p, cfg };
}

// ---- ffprobe: 尺 ---------------------------------------------------------

function probeDuration(media) {
  // ffprobe があれば正確に。無ければ ffmpeg -i の stderr から "Duration:" をパース
  if (FFPROBE) {
    try {
      const out = execFileSync(
        FFPROBE,
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=nk=1:np=1", media],
        { encoding: "utf8" }
      );
      const d = parseFloat(out.trim());
      if (d) return d;
    } catch {
      /* fall through */
    }
  }
  const r = spawnSync(FFMPEG, ["-hide_banner", "-i", media], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 16,
  });
  const m = (r.stderr || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (m) return (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
  return 0;
}

// ---- 音声抽出（キャッシュあり） ------------------------------------------

function extractAudio(media) {
  const base = path.basename(media).replace(/[^\w.\-]/g, "_");
  const wav = path.join(os.tmpdir(), `keikyo_audio_${base}.${AUDIO_RATE}.wav`);
  // 元メディアより新しいキャッシュがあれば再利用
  if (fs.existsSync(wav) && fs.statSync(wav).mtimeMs >= fs.statSync(media).mtimeMs) {
    console.log(`▶ 抽出音声のキャッシュを使用: ${wav}`);
    return wav;
  }
  console.log(`▶ 音声を抽出中… (mono ${AUDIO_RATE}Hz) 4K・巨大ファイルのため時間がかかります`);
  execFileSync(
    FFMPEG,
    ["-hide_banner", "-y", "-i", media, "-vn", "-ac", "1", "-ar", String(AUDIO_RATE), "-c:a", "pcm_s16le", wav],
    { stdio: ["ignore", "ignore", "inherit"] }
  );
  return wav;
}

// ---- silencedetect 実行＆パース ------------------------------------------

function runSilencedetect(wav, noiseDb, minDur) {
  // silencedetect の結果は stderr に出る
  const r = spawnSync(
    FFMPEG,
    ["-hide_banner", "-nostats", "-i", wav, "-af", `silencedetect=noise=${noiseDb}dB:d=${minDur}`, "-f", "null", "-"],
    { encoding: "utf8", maxBuffer: 1024 * 1024 * 64 }
  );
  const text = (r.stderr || "") + (r.stdout || "");
  const silences = [];
  let pendingStart = null;
  for (const line of text.split(/\r?\n/)) {
    let m = line.match(/silence_start:\s*(-?[\d.]+)/);
    if (m) {
      pendingStart = parseFloat(m[1]);
      continue;
    }
    m = line.match(/silence_end:\s*(-?[\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/);
    if (m) {
      const end = parseFloat(m[1]);
      const dur = parseFloat(m[2]);
      const start = pendingStart != null ? pendingStart : end - dur;
      silences.push({ start: round3(Math.max(0, start)), end: round3(end), duration: round3(dur) });
      pendingStart = null;
    }
  }
  return silences;
}

const round3 = (n) => Math.round(n * 1000) / 1000;
const sum = (arr) => arr.reduce((a, b) => a + b, 0);

// ---- メイン --------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv);
  resolveBins();
  const { media, dir, cfg } = resolveMedia(args._[0]);

  // 閾値の解決順: CLI --noise > media.json silence_noise_db > 既定 -30dB
  let noise = SILENCE_NOISE_DB;
  let noiseSource = "既定";
  if (cfg && cfg.silence_noise_db != null) {
    noise = Number(cfg.silence_noise_db);
    noiseSource = "media.json";
  }
  if (args.noise != null) {
    noise = args.noise;
    noiseSource = "コマンドライン --noise";
  }

  console.log("=== detect-silence（波形ベース無音検出） ===");
  console.log(`メディア: ${media}`);
  console.log(`閾値: ${noise}dB（${noiseSource}）, 最小継続: ${args.min}s`);
  const duration = probeDuration(media);
  console.log(`尺: ${round3(duration)} 秒`);

  const wav = extractAudio(media);

  // --- 閾値スイープ（毎回必ず表示。案件ごとに見て閾値を決める） ---
  const sweepRows = [];
  if (args.sweep) {
    console.log("");
    console.log(`▶ 閾値スイープ中…（d=${args.min}s 固定、noise を変えて比較）`);
    console.log("");
    console.log("  noise閾値 |   件数 |   合計秒 | 尺に対する割合");
    console.log("  ---------+--------+----------+---------------");
    for (const th of SWEEP_THRESHOLDS) {
      const sil = runSilencedetect(wav, th, args.min);
      const tot = round3(sum(sil.map((s) => s.duration)));
      const pct = duration ? ((tot / duration) * 100).toFixed(1) : "-";
      sweepRows.push({ th, count: sil.length, seconds: tot });
      const chosen = th === noise ? " ← 採用" : "";
      console.log(
        `  ${String(th + "dB").padStart(7)} | ${String(sil.length).padStart(6)} | ${String(tot).padStart(8)} | ${pct}%${chosen}`
      );
    }

    // --- 異常検知：ノイズフロアが高い（一部閾値で0件）等を警告 ---
    const zeroRows = sweepRows.filter((r) => r.count === 0);
    if (zeroRows.length > 0) {
      console.log("");
      console.log(
        `⚠️  一部閾値で無音0件（${zeroRows.map((r) => r.th + "dB").join(", ")}）。ノイズフロアが高い録音の可能性。`
      );
      console.log("   → この録音に合った閾値か、上のスイープを見て判断してください。");
    }
    const chosenRow = sweepRows.find((r) => r.th === noise);
    if (chosenRow && chosenRow.count === 0) {
      console.log(`❌ 採用閾値 ${noise}dB で無音0件です。閾値を見直してください（media.json / --noise）。`);
    }
    console.log("");
    console.log("★ 新しい案件では必ずこのスイープを見て閾値を決めること。前回の値を流用しない。");
  }

  // --- 採用閾値で silences.json を出力 ---
  console.log("");
  console.log(`▶ 無音検出（本番）: noise=${noise}dB, d=${args.min}s`);
  const silences = runSilencedetect(wav, noise, args.min);
  const total = round3(sum(silences.map((s) => s.duration)));

  const out = {
    source: path.basename(media),
    generated_at: new Date().toISOString(),
    params: { noise_db: noise, noise_source: noiseSource, min_dur: args.min, audio_rate: AUDIO_RATE },
    video_seconds: round3(duration),
    count: silences.length,
    total_seconds: total,
    silences,
  };
  const outPath = path.join(dir, "silences.json");
  fs.writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");

  console.log(`  検出: ${silences.length} 区間 / 合計 ${total} 秒`);
  console.log(`  出力: ${outPath}`);

  // --- 旧 transcript ロジックとの差分（cutlist.json があれば） ---
  const cutlistPath = path.join(dir, "cutlist.json");
  if (fs.existsSync(cutlistPath)) {
    try {
      const cl = JSON.parse(fs.readFileSync(cutlistPath, "utf8"));
      const oldCount = cl.stats && cl.stats.silence;
      const oldSec =
        cl.stats && Array.isArray(cl.stats.silence_histogram)
          ? round3(sum(cl.stats.silence_histogram.map((h) => h.seconds)))
          : null;
      if (oldCount != null) {
        console.log("");
        console.log("■ 旧 transcript ベース（gap≥0.5s）との差分");
        console.log(`  旧: ${oldCount} 件 / ${oldSec != null ? oldSec + " 秒" : "秒数不明"}`);
        console.log(`  新: ${silences.length} 件 / ${total} 秒（波形 ${noise}dB）`);
      }
    } catch {
      /* ignore */
    }
  }

  console.log("");
  console.log("※ カットはまだ実行しません。閾値を数値で確認し、決めてから cutlist を生成します。");
}

main();
