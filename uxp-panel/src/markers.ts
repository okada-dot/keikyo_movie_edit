/**
 * CSV → チャプターマーカー一括投入ロジック。
 *
 * API上の制約（型定義で確認済み）:
 *   - createAddMarkerAction() は Action を返す（Marker ではない）
 *   - 色は marker.createSetColorByIndexAction() で設定するが、対象 Marker は
 *     追加トランザクションがコミットされて初めて getMarkers() から取得できる
 * よって「追加」と「色設定」は 2 トランザクションに分ける。
 * やり直しは専用の「全マーカーを削除」ボタンで一括対応する。
 */

import type { premierepro, Project } from "@adobe/premierepro";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ppro = require("premierepro") as premierepro;

/** CSV の color 列で許可する色名（MAGENTA ではなく MAGNETA が正） */
export const VALID_COLORS = [
  "GREEN",
  "RED",
  "MAGNETA",
  "ORANGE",
  "YELLOW",
  "BLUE",
  "CYAN",
] as const;

export type ColorName = (typeof VALID_COLORS)[number];

/** プレビュー用の表示色（Premiere のマーカー色に近い近似値） */
export const COLOR_HEX: Record<ColorName, string> = {
  GREEN: "#3ea94f",
  RED: "#e0403a",
  MAGNETA: "#e050a0",
  ORANGE: "#e08a30",
  YELLOW: "#e0c030",
  BLUE: "#3a7ae0",
  CYAN: "#40c0d0",
};

export interface MarkerRow {
  seconds: number;
  color: ColorName;
  name: string;
  comment: string;
}

export interface ParseResult {
  rows: MarkerRow[];
  errors: string[];
}

/**
 * CSV テキストを 1 レコードずつトークナイズする。
 * ダブルクォート囲み（"" によるエスケープ）とクォート内の改行・カンマに対応。
 * 各レコードには元ファイル上の開始行番号（1 始まり）を持たせ、エラー表示に使う。
 */
function tokenizeCsv(text: string): { fields: string[]; line: number }[] {
  // BOM 除去
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const records: { fields: string[]; line: number }[] = [];
  let field = "";
  let fields: string[] = [];
  let inQuotes = false;
  let lineNo = 1;
  let recordStartLine = 1;
  let recordHasContent = false;

  const endField = () => {
    fields.push(field);
    field = "";
  };
  const endRecord = () => {
    endField();
    // 完全に空の行（1 フィールドかつ空）は無視する
    if (!(fields.length === 1 && fields[0] === "" && !recordHasContent)) {
      records.push({ fields, line: recordStartLine });
    }
    fields = [];
    recordHasContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\n") lineNo++;
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
      recordHasContent = true;
    } else if (ch === ",") {
      endField();
      recordHasContent = true;
    } else if (ch === "\r") {
      // CRLF / CR を改行として扱う。次が \n ならまとめてスキップ
      if (text[i + 1] === "\n") i++;
      lineNo++;
      endRecord();
      recordStartLine = lineNo;
    } else if (ch === "\n") {
      lineNo++;
      endRecord();
      recordStartLine = lineNo;
    } else {
      field += ch;
      if (ch.trim() !== "") recordHasContent = true;
    }
  }

  // 末尾（改行で終わっていない場合）
  if (field !== "" || fields.length > 0 || recordHasContent) {
    endRecord();
  }

  return records;
}

/**
 * CSV テキストを解析して MarkerRow[] を得る。
 * 1 行目はヘッダーとして読み飛ばす。
 * 不正な color / seconds は errors に「何行目が不正か」を含めて記録する。
 */
export function parseCsv(text: string): ParseResult {
  const records = tokenizeCsv(text);
  const rows: MarkerRow[] = [];
  const errors: string[] = [];

  if (records.length === 0) {
    errors.push("CSV が空です。");
    return { rows, errors };
  }

  // 1 行目はヘッダー。データレコードのみ処理する。
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    errors.push("データ行がありません（ヘッダーのみ）。");
    return { rows, errors };
  }

  for (const rec of dataRecords) {
    const { fields, line } = rec;

    if (fields.length < 3) {
      errors.push(
        `${line}行目: 列が足りません（seconds,color,name,comment が必要）: ${fields.join(",")}`
      );
      continue;
    }

    const secondsRaw = fields[0].trim();
    const colorRaw = fields[1].trim();
    const name = fields[2].trim();
    // comment にクォート無しのカンマが含まれる場合を考慮し、4 列目以降を結合
    const comment = fields.slice(3).join(",").trim();

    const seconds = Number(secondsRaw);
    if (secondsRaw === "" || !Number.isFinite(seconds) || seconds < 0) {
      errors.push(
        `${line}行目: seconds が不正です（0 以上の数値が必要）: '${secondsRaw}'`
      );
      continue;
    }

    const color = colorRaw.toUpperCase();
    if (!VALID_COLORS.includes(color as ColorName)) {
      errors.push(
        `${line}行目: 不正な色名 '${colorRaw}'（有効: ${VALID_COLORS.join(" / ")}）`
      );
      continue;
    }

    if (name === "") {
      errors.push(`${line}行目: name が空です。`);
      continue;
    }

    rows.push({ seconds, color: color as ColorName, name, comment });
  }

  return { rows, errors };
}

/** アクティブシーケンスと、その Markers オブジェクトを返す。無ければ null。 */
async function getActiveSequenceMarkers(project: Project) {
  const sequence = await project.getActiveSequence();
  if (!sequence) return null;
  const markers = await ppro.Markers.getMarkers(sequence);
  return { sequence, markers };
}

export interface AddResult {
  added: number;
  colored: number;
}

/**
 * MarkerRow[] を投入する。
 *   Tx1: 全マーカーを CHAPTER として追加（Undo #1）
 *   Tx2: 追加されたマーカーだけに色を設定（Undo #2）
 * 追加分は guid の差分で特定する。
 */
export async function addMarkers(
  project: Project,
  rows: MarkerRow[]
): Promise<AddResult> {
  const found = await getActiveSequenceMarkers(project);
  if (!found) {
    throw new Error(
      "アクティブなシーケンスがありません。シーケンスを開いてから実行してください。"
    );
  }
  const { sequence } = found;
  let markers = found.markers;

  // 追加前の既存マーカー guid を控える
  const beforeGuids = new Set(
    markers.getMarkers().map((m) => m.guid.toString())
  );

  // --- Tx1: マーカー追加 ---
  project.lockedAccess(() => {
    project.executeTransaction((compoundAction) => {
      for (const row of rows) {
        const action = markers.createAddMarkerAction(
          row.name,
          ppro.Marker.MARKER_TYPE_CHAPTER,
          ppro.TickTime.createWithSeconds(row.seconds),
          ppro.TickTime.TIME_ZERO,
          row.comment
        );
        compoundAction.addAction(action);
      }
    }, "慶教: チャプターマーカー一括追加");
  });

  // コミット後の Markers を取り直し、追加分（guid が新規）を特定する
  markers = await ppro.Markers.getMarkers(sequence);
  const newMarkers = markers
    .getMarkers()
    .filter((m) => !beforeGuids.has(m.guid.toString()));

  // 追加した Marker を、seconds + name で対応する row にひも付けて色を割り当てる
  const pending = rows.map((row) => ({ row, used: false }));
  const toColor: { marker: (typeof newMarkers)[number]; color: ColorName }[] = [];

  for (const marker of newMarkers) {
    const start = marker.getStart().seconds;
    const mname = marker.getName();
    let hit = pending.find(
      (p) => !p.used && p.row.name === mname && Math.abs(p.row.seconds - start) < 0.001
    );
    // 予期せぬ丸め等で一致しない場合は name のみ、それも無ければ順序でフォールバック
    if (!hit) hit = pending.find((p) => !p.used && p.row.name === mname);
    if (!hit) hit = pending.find((p) => !p.used);
    if (hit) {
      hit.used = true;
      toColor.push({ marker, color: hit.row.color });
    }
  }

  // --- Tx2: 色設定 ---
  if (toColor.length > 0) {
    project.lockedAccess(() => {
      project.executeTransaction((compoundAction) => {
        for (const { marker, color } of toColor) {
          const colorIndex = ppro.Constants.MarkerColor[color];
          compoundAction.addAction(
            marker.createSetColorByIndexAction(colorIndex)
          );
        }
      }, "慶教: マーカー色設定");
    });
  }

  return { added: newMarkers.length, colored: toColor.length };
}

/** アクティブシーケンス上の全マーカーを 1 トランザクションで削除する。 */
export async function removeAllMarkers(project: Project): Promise<number> {
  const found = await getActiveSequenceMarkers(project);
  if (!found) {
    throw new Error(
      "アクティブなシーケンスがありません。シーケンスを開いてから実行してください。"
    );
  }
  const { markers } = found;
  const list = markers.getMarkers();
  if (list.length === 0) return 0;

  project.lockedAccess(() => {
    project.executeTransaction((compoundAction) => {
      for (const marker of list) {
        compoundAction.addAction(markers.createRemoveMarkerAction(marker));
      }
    }, "慶教: 全マーカー削除");
  });

  return list.length;
}
