#!/usr/bin/env node
/**
 * cutlist-to-fcpxml.js
 *
 * cutlist.json（削除区間）の補集合＝「残す区間」を計算し、Premiere が書き出した
 * FCP7 XML（xmeml）の雛形を流用して、カット済みタイムラインの XML を生成する。
 *
 * 【設計】
 *   - 元シーケンスは触らない。雛形 XML を読み取り専用の型として使い、別ファイルに出力
 *   - 雛形の clipitem ブロック（V1/A1/A2 の3つ）を丸ごと抽出し、
 *     数値（start/end/in/out/duration/pproTicks）と id / link だけを差し替えて N 複製
 *   - video と audio に「同一フレーム」の in/out を書くので音ズレは構造的に起きない
 *   - 生成物は人間が Premiere の File > Import で読み込む（UXP の取り込みAPIは無い）
 *
 * 使い方:
 *   node scripts/cutlist-to-fcpxml.js <projectディレクトリ> [--keep N] [--out ファイル名] [--name 表示名]
 *     --keep N : 先頭 N 個の「残す区間」だけを使う（フェーズ1の検証用。省略時は全区間）
 *     --out    : 出力ファイル名（省略時 cut_result.xml）
 */

const fs = require("fs");
const path = require("path");

// 59.94fps DF（雛形の rate: timebase=60, ntsc=TRUE より）
const FPS_NUM = 60000;
const FPS_DEN = 1001;
const TICKS_PER_FRAME = 4237833600n; // 雛形で検算済み（pproTicksOut / out フレーム）

const secToFrame = (s) => Math.round((s * FPS_NUM) / FPS_DEN);
const frameToSec = (f) => (f * FPS_DEN) / FPS_NUM;

// ---- 引数 ----------------------------------------------------------------

function parseArgs(argv) {
  const a = { _: [], keep: null, out: "cut_result.xml", name: null };
  for (let i = 2; i < argv.length; i++) {
    const t = argv[i];
    if (t === "--keep") a.keep = parseInt(argv[++i], 10);
    else if (t === "--out") a.out = argv[++i];
    else if (t === "--name") a.name = argv[++i];
    else a._.push(t);
  }
  return a;
}

// ---- 雛形からブロックを抽出 ----------------------------------------------

function extractClip(doc, id) {
  // 先頭の空白（タブ）ごと clipitem ブロックを取り出す
  // clipitem-2/3 は id の後に premiereChannelType 等の属性が続くため [^>]* を許容
  const re = new RegExp(`[ \\t]*<clipitem id="${id}"[^>]*>[\\s\\S]*?</clipitem>`);
  const m = doc.match(re);
  if (!m) throw new Error(`雛形に clipitem id="${id}" が見つかりません。`);
  return m[0];
}

// ---- clipitem を1区間ぶんに変形 ------------------------------------------

/**
 * tpl: 抽出した clipitem ブロック文字列
 * seg: {inF,outF,startF,endF,lenF} フレーム値
 * idx: 区間番号（1始まり）= clipindex / id 採番に使う
 * isVideo, isFirstVideo: 映像で最初のクリップだけ <file> 実体を残す
 */
function mutateClip(tpl, seg, idx, isVideo, isFirstVideo) {
  const vid = `clipitem-${(idx - 1) * 3 + 1}`;
  const a1 = `clipitem-${(idx - 1) * 3 + 2}`;
  const a2 = `clipitem-${(idx - 1) * 3 + 3}`;
  const inTicks = (BigInt(seg.inF) * TICKS_PER_FRAME).toString();
  const outTicks = (BigInt(seg.outF) * TICKS_PER_FRAME).toString();

  // <file ...> で頭・ファイル・尾に分割
  const fileStart = tpl.indexOf("<file");
  let head = tpl.slice(0, fileStart);
  const rest = tpl.slice(fileStart);
  let fileEnd, fileBlock;
  if (/^<file id="file-1"\/>/.test(rest)) {
    fileEnd = rest.indexOf("/>") + 2; // 自己完結（音声）
  } else {
    fileEnd = rest.indexOf("</file>") + "</file>".length; // 実体ブロック（映像1本目）
  }
  fileBlock = rest.slice(0, fileEnd);
  let tail = rest.slice(fileEnd);

  // 頭部：clipitem レベルの数値（各1回のみ）を差し替え
  head = head
    .replace(/<duration>\d+<\/duration>/, `<duration>${seg.lenF}</duration>`)
    .replace(/<start>-?\d+<\/start>/, `<start>${seg.startF}</start>`)
    .replace(/<end>\d+<\/end>/, `<end>${seg.endF}</end>`)
    .replace(/<in>\d+<\/in>/, `<in>${seg.inF}</in>`)
    .replace(/<out>\d+<\/out>/, `<out>${seg.outF}</out>`)
    .replace(/<pproTicksIn>\d+<\/pproTicksIn>/, `<pproTicksIn>${inTicks}</pproTicksIn>`)
    .replace(/<pproTicksOut>\d+<\/pproTicksOut>/, `<pproTicksOut>${outTicks}</pproTicksOut>`);

  // ファイルブロック：映像は1本目だけ実体、それ以外は空参照
  let fileOut = fileBlock;
  if (isVideo && !isFirstVideo) fileOut = '<file id="file-1"/>';

  // 尾部：link の clipindex を区間番号に
  tail = tail.replace(/<clipindex>\d+<\/clipindex>/g, `<clipindex>${idx}</clipindex>`);

  let block = head + fileOut + tail;
  // id / linkclipref のトークンを差し替え（masterclip-1 / file-1 は対象外）
  block = block
    .replace(/clipitem-1\b/g, "§V§")
    .replace(/clipitem-2\b/g, "§A1§")
    .replace(/clipitem-3\b/g, "§A2§");
  block = block.split("§V§").join(vid).split("§A1§").join(a1).split("§A2§").join(a2);
  return block;
}

// ---- メイン --------------------------------------------------------------

function main() {
  const args = parseArgs(process.argv);
  const dir = path.resolve(args._[0] || ".");
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error(`ディレクトリが見つかりません: ${dir}`);
    process.exit(1);
  }

  // cutlist.json
  const cutlistPath = path.join(dir, "cutlist.json");
  if (!fs.existsSync(cutlistPath)) {
    console.error(`cutlist.json がありません: ${cutlistPath}`);
    process.exit(1);
  }
  const cutlist = JSON.parse(fs.readFileSync(cutlistPath, "utf8"));

  // 雛形 XML を探す（出力ファイルは除外）
  const OUT_NAMES = new Set(["cut_result.xml", "test_3cuts.xml", args.out]);
  const xmls = fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith(".xml") && !OUT_NAMES.has(f));
  if (xmls.length === 0) {
    console.error("雛形 FCP XML が見つかりません（Premiere で Final Cut Pro XML を書き出してください）。");
    process.exit(1);
  }
  if (xmls.length > 1) console.warn(`⚠️ 複数の XML。雛形として先頭を使用: ${xmls[0]}`);
  const refPath = path.join(dir, xmls[0]);
  const doc = fs.readFileSync(refPath, "utf8");

  // 総フレーム（シーケンス duration。<uuid> 直後の <duration>）
  const seqDurM = doc.match(/<\/uuid>\s*<duration>(\d+)<\/duration>/);
  if (!seqDurM) {
    console.error("雛形からシーケンス総尺 <duration> を取得できませんでした。");
    process.exit(1);
  }
  const totalFrames = parseInt(seqDurM[1], 10);

  // シーケンス名（最初の <name>）
  const seqNameM = doc.match(/<name>([^<]*)<\/name>/);
  const seqName = seqNameM ? seqNameM[1] : "sequence";

  // 「残す区間」＝ cuts の補集合（フレーム空間で計算）
  const cutsF = (cutlist.cuts || [])
    .map((c) => ({ s: secToFrame(c.start), e: secToFrame(c.end) }))
    .sort((a, b) => a.s - b.s);
  const keeps = [];
  let pos = 0;
  for (const c of cutsF) {
    const cs = Math.max(c.s, 0);
    const ce = Math.min(c.e, totalFrames);
    if (cs > pos) keeps.push({ inF: pos, outF: cs });
    pos = Math.max(pos, ce);
  }
  if (pos < totalFrames) keeps.push({ inF: pos, outF: totalFrames });

  let useKeeps = keeps.filter((k) => k.outF > k.inF);
  const totalKeepAvailable = useKeeps.length;
  if (args.keep != null) useKeeps = useKeeps.slice(0, args.keep);

  // タイムライン位置を割り当て（ギャップ無し連結）
  let tl = 0;
  for (const k of useKeeps) {
    k.lenF = k.outF - k.inF;
    k.startF = tl;
    k.endF = tl + k.lenF;
    tl += k.lenF;
  }
  const totalKeptFrames = tl;

  // 雛形の3ブロックを抽出
  const vTpl = extractClip(doc, "clipitem-1");
  const a1Tpl = extractClip(doc, "clipitem-2");
  const a2Tpl = extractClip(doc, "clipitem-3");

  // N 複製を生成
  const vOut = useKeeps.map((k, i) => mutateClip(vTpl, k, i + 1, true, i === 0)).join("\n");
  const a1Out = useKeeps.map((k, i) => mutateClip(a1Tpl, k, i + 1, false, false)).join("\n");
  const a2Out = useKeeps.map((k, i) => mutateClip(a2Tpl, k, i + 1, false, false)).join("\n");

  // 雛形を複製して clipitem を差し替え
  let outDoc = doc;
  outDoc = outDoc.split(vTpl).join(vOut);
  outDoc = outDoc.split(a1Tpl).join(a1Out);
  outDoc = outDoc.split(a2Tpl).join(a2Out);

  // シーケンス総尺・uuid・名前を差し替え
  const newName = args.name || `${seqName}${args.keep != null ? "_test" : "_v2_cut"}`;
  const newUuid = args.keep != null
    ? "deadbeef-0000-0000-0000-000000000001"
    : "deadbeef-0000-0000-0000-000000000002";
  outDoc = outDoc.replace(/(<\/uuid>\s*<duration>)\d+(<\/duration>)/, `$1${totalKeptFrames}$2`);
  outDoc = outDoc.replace(/<uuid>[^<]*<\/uuid>/, `<uuid>${newUuid}</uuid>`);
  outDoc = outDoc.replace(`<name>${seqName}</name>`, `<name>${newName}</name>`);

  const outPath = path.join(dir, args.out);
  fs.writeFileSync(outPath, outDoc);

  // レポート
  const keptSec = frameToSec(totalKeptFrames);
  const origSec = frameToSec(totalFrames);
  console.log("=== cutlist-to-fcpxml ===");
  console.log(`雛形    : ${refPath}`);
  console.log(`出力    : ${outPath}`);
  console.log(`シーケンス名: ${newName}`);
  console.log("");
  console.log(`総「残す区間」: ${totalKeepAvailable} 個`);
  console.log(`今回使用      : ${useKeeps.length} 区間${args.keep != null ? `（--keep ${args.keep}／フェーズ1検証）` : "（全区間）"}`);
  console.log(`カット箇所    : ${Math.max(0, useKeeps.length - 1)} 箇所（残す区間の間）`);
  console.log(`元尺 ${origSec.toFixed(2)}秒 → 出力尺 ${keptSec.toFixed(2)}秒（${totalKeptFrames}フレーム）`);
  console.log("");
  console.log("使用した残す区間（秒 / フレーム）:");
  useKeeps.forEach((k, i) => {
    console.log(
      `  #${i + 1}: src[${frameToSec(k.inF).toFixed(2)}〜${frameToSec(k.outF).toFixed(2)}s] ` +
        `= frame[${k.inF}〜${k.outF}] → TL[${frameToSec(k.startF).toFixed(2)}〜${frameToSec(k.endF).toFixed(2)}s]`
    );
  });
  console.log("");
  console.log("※ 元 XML は未改変。生成物を Premiere の File > Import で読み込んで確認してください。");
}

main();
