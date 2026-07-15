/**
 * 文字起こし（トランスクリプト）書き出しロジック。
 *
 * ppro.Transcript.exportToJSON(clipProjectItem) で JSON 文字列を取得する。
 * 対象クリップは「選択中のプロジェクトアイテム」を優先し、無ければプロジェクト
 * 内のクリップから文字起こしを持つものを探す。
 * 文字起こしの有無は ppro.Transcript.hasTranscript() で判定する。
 *
 * 公式実装例: docs/reference_transcript.ts / JSON仕様: docs/transcript_format_spec.json
 */

import type {
  premierepro,
  Project,
  ClipProjectItem,
  ProjectItem,
} from "@adobe/premierepro";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const ppro = require("premierepro") as premierepro;

/** プロジェクトパネルで選択中のアイテムのうち、クリップにキャストできるものを返す。 */
async function getSelectedClips(project: Project): Promise<ClipProjectItem[]> {
  const selection = await ppro.ProjectUtils.getSelection(project);
  const items = await selection.getItems();
  const clips: ClipProjectItem[] = [];
  for (const item of items) {
    const clip = ppro.ClipProjectItem.cast(item);
    if (clip) clips.push(clip);
  }
  return clips;
}

/** プロジェクト内（フォルダ含む）の全クリップを再帰的に集める（選択が無い場合のフォールバック）。 */
async function getAllClips(project: Project): Promise<ClipProjectItem[]> {
  const root = await project.getRootItem();
  const queue: ProjectItem[] = await root.getItems();
  const clips: ClipProjectItem[] = [];
  for (let i = 0; i < queue.length; i++) {
    const item = queue[i];
    const clip = ppro.ClipProjectItem.cast(item);
    if (clip) {
      clips.push(clip);
    } else {
      const folder = ppro.FolderItem.cast(item);
      if (folder) queue.push(...(await folder.getItems()));
    }
  }
  return clips;
}

export interface TranscriptExport {
  clipName: string;
  json: string;
}

/**
 * 文字起こしを持つクリップを見つけて JSON を書き出す。
 * 選択中クリップ → プロジェクト全体 の順に探し、文字起こしがある最初のクリップを使う。
 * 見つからなければ理由を添えて throw する（UI 側でエラー表示）。
 */
export async function exportTranscript(
  project: Project
): Promise<TranscriptExport> {
  const selected = await getSelectedClips(project);
  const usingSelection = selected.length > 0;
  const candidates = usingSelection ? selected : await getAllClips(project);

  if (candidates.length === 0) {
    throw new Error(
      "対象クリップが見つかりません。プロジェクトパネルでクリップを選択してから実行してください。"
    );
  }

  const withTranscript = candidates.filter((c) =>
    ppro.Transcript.hasTranscript(c)
  );

  if (withTranscript.length === 0) {
    const where = usingSelection
      ? "選択中のクリップ"
      : "プロジェクト内のクリップ";
    throw new Error(
      `${where}に文字起こしがありません。Premiere の文字起こしツールで生成してから実行してください。`
    );
  }

  const clip = withTranscript[0];
  const json = await ppro.Transcript.exportToJSON(clip);
  if (!json) {
    throw new Error(`「${clip.name}」の文字起こし書き出しに失敗しました。`);
  }

  return { clipName: clip.name, json };
}
