# 開発ログ

慶教ゼミナール動画編集自動化パイプラインの設計判断・検証の記録。時系列。

---

## 2026-07-13 〜 07-15：カット自動化パイプラインの確立

### パイプライン全体
```
transcript.json（Premiere文字起こし）
  ├─ detect-silence.js ──→ silences.json    （無音＝音声波形 / ffmpeg silencedetect）
  └─ transcript-to-cutlist.js（フィラー＝transcript）
        ↓ 波形無音 + フィラー をマージ
      cutlist.json ＋ markers.csv / markers_review.csv
        ↓
      cutlist-to-fcpxml.js ──→ cut_result.xml
        ↓
      人間が Premiere で File > Import（新シーケンス・非破壊）
```

### 主要な設計判断と、その根拠（実データ検証済み）

**1. fps は 59.94 DF（当初 29.97 と誤記）**
- タイムコードのセミコロン表記（`00;00;00;00`）は DF を示すだけで fps=29.97 を意味しない。59.94 も同じ表記
- 対策：位置指定は必ず `TickTime.createWithSeconds()` / フレームは `round(秒×60000/1001)`。fps 非依存

**2. transcript の word 間ギャップは「無音」ではない → 無音カットは波形のみ**
- 実例：「チャットGPTの」の GPT が文字起こし欠落し `チャット`→`の` に0.76秒ギャップ。transcript基準で切ると実音声が消え意味崩壊
- 実測：当該区間 mean -19.8dB（＝発話）。波形ではどの閾値でも無音判定されず＝原理的に事故らない
- 役割分担：**無音カット=ffmpeg波形のみ / transcript=フィラー・言い直し・テロップ**

**3. フィラーカットは disfluencyタグ ＋ テキスト一致 の OR**
- `disfluency` タグ付き=text空=同一集合（Premiereが検出したが文字化しなかったフィラー音声＝本命）
- 文字化されたフィラー語（なんか/えー/あの）はタグ無し → テキスト一致で拾う
- ③ text空&dur>0&タグ無し → 黄マーカー保留（安全網）

**4. 無音の閾値は録音環境依存。案件ごとに media.json で指定**
- _sample はノイズフロアが高く -40dB以下は無音0件。既定 -30dB（144.7秒/10%）
- `detect-silence.js` は毎回スイープを表示し、厳しめ閾値で0件なら警告。前回値を流用しない

**5. 無音の例外（笑い/驚き）保留は撤廃**
- 反応語（おお/笑）は音声なので波形の無音区間に入らず自動的に残る。反応の直前の無音は通常カット
- 3秒超の無音はカットしつつオレンジマーカーで記録（人間が後検証）

**6. Premiere の話者識別は過剰分割。実出演は基本2人**
- speakers.json（案件ごと）で UUID→実名/色を指定、`merge_into` で誤検出を統合

### ★最重要の設計転換：カット実行＝FCP7 XML書き出し方式（2026-07-15）

**問題：UXPにクリップ分割（レザー/Add Edit）APIが存在しない。**
- 全 `create*Action` を洗い出しても split/razor/addEdit は無い
- `createRemoveItemsAction` は「独立済みトラックアイテム丸ごと」のリップル削除のみ
- → 連続1クリップの内部区間をパネルから切ることは不可能

**解決：カット済みタイムラインを FCP7 XML（xmeml v4）生成 → 人間が File > Import。**
- 元シーケンス完全無傷（別ファイル・非破壊）／破壊的カットパネルは不要に
- video/audio に同一フレーム in/out を書くので音ズレが構造的に起きない
- 正解フォーマットは Premiere自身に FCP XML を書き出させて雛形化（推測排除）
- 雛形の clipitem を丸ごと流用し数値・id・link だけ差し替えて N 複製
- フレーム = `round(秒×60000/1001)`、1フレーム=4,237,833,600 ティック
- 音声はステレオを A1/A2 に分解、`<file>` 実体は映像1本目のみ

**検証（`projects/_sample`、24分02秒/59.94DF/4K HEVC/ステレオ音声）：**
- フェーズ1（3区間テスト `test_3cuts.xml`）：実機Import成功。音ズレ無し・V/Aリンク正常・継ぎ目正常
- フェーズ2（全区間 `cut_result.xml`）：150残す区間/149カット、元24:02 → 21:26.08（-156.36秒/10.8%）
  - 自動検証：450 clipitem・V/A全区間同期・ギャップ無し連結・pproTicks整合・file実体1回
  - cutlist の154カットのうち6個は1フレーム未満スリバーで隣接カットに吸収（150区間に。総カット秒数は156.36秒で完全一致＝内容欠落なし）

### 環境メモ
- ffmpeg は Homebrew 非依存（非管理者アカウント）。`~/bin/ffmpeg`（evermeet版 v8.1.2）を findBin が自動発見。**ffprobe は無し**（尺は `ffmpeg -i` からパース）
- 4K素材は projectにコピーせず `media.json` で絶対パス参照（.gitignore済・巨大）
