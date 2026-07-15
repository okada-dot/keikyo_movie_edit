/**
 * コンソール（#plugin-body）へのログ出力ユーティリティ。
 * 参考実装（premiere-api / src/utils.ts）を踏襲。
 */

export const log = (msg: string, color?: string) => {
  const console = document.querySelector("#plugin-body")!;
  console.innerHTML += color
    ? `<span style='color:${color}'>${escapeHtml(msg)}</span><br />`
    : `${escapeHtml(msg)}<br />`;

  console.scrollTop = console.scrollHeight;
};

export const clearLog = () =>
  (document.querySelector("#plugin-body")!.innerHTML = "");

export const registerClick = (
  id: string,
  cb: (this: Element, event: Event) => void
) => {
  document.querySelector(`#${id}`)?.addEventListener("click", cb);
};

/** CSV由来の文字列をそのままinnerHTMLに入れるため、最低限のエスケープを行う。 */
export const escapeHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
