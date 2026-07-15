/**
 * 慶教 マーカー投入パネル — エントリポイント。
 *
 * 機能:
 *   1. CSV を選択 → 内容をプレビュー（件数 / 色ごとの内訳 / 一覧）
 *   2. マーカーを投入 → アクティブシーケンスにチャプターマーカーを色付きで一括投入
 *   3. 全マーカーを削除 → やり直し用
 *
 * Claude Code は Premiere を直接操作できない。このパネルが CSV を読んで反映する。
 */

import { log, clearLog, registerClick, escapeHtml } from "./src/utils";
import {
  parseCsv,
  addMarkers,
  removeAllMarkers,
  COLOR_HEX,
  type MarkerRow,
  type ColorName,
} from "./src/markers";
import { exportTranscript } from "./src/transcript";
import type { premierepro } from "@adobe/premierepro";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ppro = require("premierepro") as premierepro;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const uxp = require("uxp") as typeof import("uxp");

/** 直近に読み込み・検証済みの投入対象。エラーがある間は null（投入不可）。 */
let currentRows: MarkerRow[] | null = null;

async function getProject() {
  const project = await ppro.Project.getActiveProject();
  if (!project) {
    log("プロジェクトが開かれていません。", "#e0403a");
    return null;
  }
  return project;
}

/** 秒を mm:ss.s 形式に整形（ログ・プレビュー表示用）。 */
function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, "0")}`;
}

/** プレビュー領域に「何件を・どの色で立てるか」を描画する。 */
function renderPreview(rows: MarkerRow[]) {
  const el = document.querySelector("#preview")!;

  // 色ごとの内訳
  const counts = new Map<ColorName, number>();
  for (const r of rows) counts.set(r.color, (counts.get(r.color) ?? 0) + 1);

  let breakdown = "";
  for (const [color, n] of counts) {
    breakdown += `<span class="tag"><span class="swatch" style="background:${COLOR_HEX[color]}"></span>${color} × ${n}</span>`;
  }

  let table =
    "<table><thead><tr><th>時刻</th><th>色</th><th>名前</th><th>コメント</th></tr></thead><tbody>";
  for (const r of rows) {
    table +=
      `<tr>` +
      `<td>${fmtTime(r.seconds)}<br /><span class="sub">${r.seconds}s</span></td>` +
      `<td><span class="swatch" style="background:${COLOR_HEX[r.color]}"></span>${r.color}</td>` +
      `<td>${escapeHtml(r.name)}</td>` +
      `<td class="cmt">${escapeHtml(r.comment)}</td>` +
      `</tr>`;
  }
  table += "</tbody></table>";

  el.innerHTML =
    `<div class="summary"><b>${rows.length} 件</b> のマーカーを投入します</div>` +
    `<div class="breakdown">${breakdown}</div>` +
    table;
}

/** プレビューを消す。 */
function clearPreview() {
  document.querySelector("#preview")!.innerHTML =
    "<div class='placeholder'>CSV を選択するとプレビューが表示されます。</div>";
}

async function selectCsvClicked() {
  currentRows = null;
  clearPreview();

  let text: string;
  try {
    // @ts-expect-error - uxp.storage.localFileSystem は型が正しく付いていない
    const file = await uxp.storage.localFileSystem.getFileForOpening({
      types: ["csv"],
    });
    if (!file || !file.isFile) {
      log("CSV が選択されませんでした。", "#e0c030");
      return;
    }
    text = await file.read();
    log(`CSV を読み込みました: ${file.name}`, "#40c0d0");
  } catch (err) {
    log(`CSV の読み込みに失敗しました: ${err}`, "#e0403a");
    return;
  }

  const { rows, errors } = parseCsv(text);

  if (errors.length > 0) {
    log(`CSV に ${errors.length} 件のエラーがあります。投入は中断します:`, "#e0403a");
    for (const e of errors) log(`  ・${e}`, "#e0403a");
    currentRows = null;
    document.querySelector("#preview")!.innerHTML =
      "<div class='placeholder' style='color:#e0403a'>エラーがあるため投入できません。CSV を修正して選び直してください。</div>";
    return;
  }

  if (rows.length === 0) {
    log("有効なデータ行がありませんでした。", "#e0c030");
    return;
  }

  currentRows = rows;
  renderPreview(rows);
  log(`検証 OK: ${rows.length} 件のマーカーを投入できます。`, "#3ea94f");
}

async function addMarkersClicked() {
  if (!currentRows || currentRows.length === 0) {
    log("先に「CSVを選択」で有効な CSV を読み込んでください。", "#e0c030");
    return;
  }
  const project = await getProject();
  if (!project) return;

  try {
    log(`マーカーを投入中… (${currentRows.length} 件)`);
    const { added, colored } = await addMarkers(project, currentRows);
    log(
      `完了: ${added} 件のマーカーを追加し、${colored} 件に色を設定しました。`,
      "#3ea94f"
    );
    if (colored < added) {
      log(
        `注意: ${added - colored} 件は色設定の対応付けに失敗しました。手動で確認してください。`,
        "#e0c030"
      );
    }
    log("※ Undo は 2 段階（色設定→追加）。やり直しは「全マーカーを削除」が確実です。", "#40c0d0");
  } catch (err) {
    log(`投入に失敗しました: ${err instanceof Error ? err.message : err}`, "#e0403a");
  }
}

async function removeAllClicked() {
  const project = await getProject();
  if (!project) return;

  try {
    const n = await removeAllMarkers(project);
    if (n === 0) {
      log("削除するマーカーはありませんでした。", "#e0c030");
    } else {
      log(`${n} 件のマーカーを削除しました。`, "#3ea94f");
    }
  } catch (err) {
    log(`削除に失敗しました: ${err instanceof Error ? err.message : err}`, "#e0403a");
  }
}

async function exportTranscriptClicked() {
  const project = await getProject();
  if (!project) return;

  let result;
  try {
    log("文字起こしを書き出し中…");
    result = await exportTranscript(project);
  } catch (err) {
    log(`${err instanceof Error ? err.message : err}`, "#e0403a");
    return;
  }
  log(`「${result.clipName}」から文字起こしを取得しました。`, "#3ea94f");

  // 保存ダイアログ（既定名 transcript.json。projects/_sample/ 等に保存）
  try {
    // @ts-expect-error - uxp.storage.localFileSystem は型が正しく付いていない
    const file = await uxp.storage.localFileSystem.getFileForSaving(
      "transcript.json",
      { types: ["json"] }
    );
    if (!file) {
      log("保存がキャンセルされました。", "#e0c030");
      return;
    }
    await file.write(result.json);
    log(`保存しました: ${file.nativePath ?? file.name}`, "#40c0d0");
    log("※ projects/_sample/transcript.json に置くと次工程で使えます。", "#40c0d0");
  } catch (err) {
    log(`保存に失敗しました: ${err instanceof Error ? err.message : err}`, "#e0403a");
  }
}

// --- イベント登録 ---
registerClick("btn-export-transcript", exportTranscriptClicked);
registerClick("btn-select-csv", selectCsvClicked);
registerClick("btn-add-markers", addMarkersClicked);
registerClick("btn-remove-all", removeAllClicked);
registerClick("btn-clear-log", () => clearLog());

clearPreview();
log("慶教 マーカー投入パネルを起動しました。");
