# nest-crm-data-pipeline

gbiz info から取得した企業データ (CSV) を元に、営業用の架電リストを作成し、別途作成した CRM へ登録するためのデータパイプラインです。CSV には電話番号がないため、住所や社名を使って Google Places API から電話番号を収集します。

## 目的
- 巨大な企業データ (約 3.4GB CSV) をローカルで効率的に処理する
- 住所/社名を元に電話番号を収集し、CRM に登録できるデータを作る
- 取得元が増えても拡張できる構成にする

## データソース
- gbiz info の企業 CSV (主データ)
- Google Places API (電話番号取得)

## システム全体像
1. CSV を DuckDB で読み込み、必要カラムだけ抽出して正規化
2. 正規化済みデータを Postgres にロード
3. BullMQ で非同期に Places API を呼び出し、電話番号候補を収集
4. 候補をスコアリングして確定電話番号を作成
5. CRM へ登録 (差分更新)
6. UI で進捗・失敗・統計・サンプル確認

## 技術スタック (JavaScript 寄り)
- 実行環境: Node.js
- CSV/ETL: DuckDB (Node から SQL 実行)
- API/サービス: NestJS
- ジョブキュー: BullMQ + Redis
- DB: Postgres
- キャッシュ: Redis
- CLI: zx or Commander.js
- UI: Next.js (軽量な管理画面: 進捗/失敗/統計/サンプル確認)
- モノレポ: Turborepo

## 開発/実行環境
- Mac mini (M4 チップ)
- 32GB ユニファイドメモリ
- 512GB SSD

この構成でローカル実行する。API のレート制限に合わせて並列数と再試行を制御する。

## 主要コンポーネント
### 1) 正規化・抽出
- 住所のゆれ (丁目/番地、全角/半角など) を揃える
- 会社名のゆれを整理
- 必要なカラムのみ抽出して軽量化

### 2) 電話番号収集
- 住所 + 会社名で検索
- 取得結果はキャッシュし、同一検索を避ける
- 失敗時は再試行キューへ

### 3) スコアリング/重複排除
- 会社名一致度、住所一致度、取得元の信頼度でスコア化
- 1社1電話番号へ集約

### 4) CRM 連携
- CRM 形式へ変換
- 差分更新に対応

### 5) 管理 UI
- ジョブの進捗、失敗件数、取得率などを確認
- 詳細データの全件表示はしない (サンプルのみ)
- 再試行や停止などの操作を提供

## 仕様 (構築に必要な確定事項)
### 入力 CSV (gbiz info)
使用する列は以下に限定する。列名は CSV ヘッダと一致させる。
- 必須: `法人番号`, `商号または名称`, `都道府県`, `市区町村（郡）`, `番地以下`, `郵便番号`
- 任意: `商号または名称（カナ）`, `WebサイトURL`, `事業概要`, `事業種目`, `最終更新日`

### 正規化ルール
- 住所: `都道府県` + `市区町村（郡）` + `番地以下` を連結し `normalized_address` を作成
- 会社名: `商号または名称` の全角/半角スペースを除去し `normalized_name` を作成
- 郵便番号: `-` を除去して 7 桁に統一

### Google Places API 取得仕様
- 取得対象: `formatted_phone_number` を保存する
- 検索クエリ: `normalized_name` + `normalized_address` の組み合わせ
- 同一クエリはキャッシュして再利用する
- 失敗時は最大 3 回まで再試行する

### 電話番号候補の採用ルール
- 会社名一致度と住所一致度を 0-1 のスコアで算出する
- 一致度が最も高い候補を `primary_phone_number` とする
- スコアが同一の場合は最終更新日が新しいレコードを優先する

### 出力 (CRM 連携用)
CRM に渡すデータは以下に固定する。
- `corp_number` (法人番号)
- `company_name` (商号または名称)
- `address` (normalized_address)
- `phone_number` (primary_phone_number)
- `website` (WebサイトURL)
- `source` (固定値 `gbiz-info`)

### ジョブ定義
- `ingest`: CSV 読み込み、正規化、Postgres へロード
- `enrich`: Places API 呼び出し、結果保存
- `score`: 電話番号の採用決定
- `export`: CRM 連携用データ生成

### UI 最低要件
- 進捗: ジョブ別の処理件数/失敗件数
- 統計: 電話番号取得率、API 失敗率
- サンプル: 最新 50 件の結果一覧
- 操作: ジョブ再試行/停止

## データフロー
```
gbiz CSV
  -> DuckDB 正規化/抽出
  -> Postgres
  -> BullMQ (Places API)
  -> 電話番号スコアリング
  -> CRM 登録
  -> UI で可視化
```

## ローカル実行 (ingest)
前提: ルートで `npm install` を済ませる。

環境変数:
- `DATABASE_URL` (必須)
- `GBIZ_CSV_PATH` (必須)
- `INGEST_BATCH_SIZE` (任意, デフォルト 1000)
- `INGEST_LIMIT` (任意, 件数制限)

実行例:
```
DATABASE_URL=postgres://user:pass@localhost:5432/db \
GBIZ_CSV_PATH=data/raw/Kihonjoho_UTF-8.csv \
npm run ingest -w apps/api
```

## リポジトリ構成
Docker は使わず、Turborepo でローカル開発する。

```
apps/
  api/          # NestJS: API, worker, Places 連携
  admin/        # Next.js: 管理 UI
  cli/          # zx/Commander: バッチ実行
packages/
  shared/       # 共有型定義・共通ロジック
  db/           # スキーマ/マイグレーション
  config/       # 共通設定
data/
  raw/          # 元 CSV (巨大ファイル)
  work/         # 正規化/中間データ
scripts/        # 補助スクリプト
```

### Turborepo 運用方針
- 依存関係を apps/packages に分割して管理
- `apps/api` と `apps/admin` を並行開発
- `apps/cli` でバッチ起動/再試行を行う

## 非対象 (現時点)
- タウンワーク/Indeed など追加ソースの収集
- 取得元ごとの信頼度重み付け
- 架電結果のフィードバックループ

## 開発ステータス
- README の仕様確定
- Turborepo の骨組み作成
- `apps/api` (NestJS) と `apps/admin` (Next.js) を初期化
