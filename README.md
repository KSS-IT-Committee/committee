# committee

KSS-IT-Committee の Web アプリ (2026 年度の行事サイト + 委員会サイト) と DB スキーマをまとめたモノレポです。
以前は別々のリポジトリでしたが、全履歴ごとここに統合しました。

| ディレクトリ                                | 旧リポジトリ                         | 本番 URL                                                            |
| ------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------- |
| `apps/2026-event-week-top`                  | 2026-event-week-top                  | https://2026.kss-it.com (共有ログイン `/login`)                     |
| `apps/2026-sousakuten-equipment-management` | 2026-sousakuten-equipment-management | https://equipment.2026.kss-it.com                                   |
| `apps/2026-sousakuten-info`                 | 2026-sousakuten-info                 | https://sousakuten-info.2026.kss-it.com                             |
| `apps/2026-sousakuten-top`                  | 2026-sousakuten-top                  | https://sousakuten-top.2026.kss-it.com                              |
| `apps/2026-taiikusai-top`                   | 2026-taiikusai-top                   | https://taiikusai.2026.kss-it.com                                   |
| `apps/2026-chorus`                          | 2026-chorus                          | https://chorus.2026.kss-it.com                                      |
| `apps/2026-video`                           | —                                    | https://video.kss-it.com (映像配信委員会の動画共有)                 |
| `apps/committee`                            | KSS-IT-Committee.github.io           | https://kss-it.com (独自 DB `committee`・独自ログイン)              |
| `packages/shared`                           | —                                    | 全アプリ共通のライブラリ (`@kss/shared`)                            |
| `packages/db`                               | 2026-db                              | 共有 DB `appdata` の正式スキーマ + 唯一のマイグレーター (`@kss/db`) |

## 使い方

```bash
npm ci                                    # ルートで 1 回だけ。node_modules はルートに 1 つ
npm run dev -w apps/2026-sousakuten-info  # 1 アプリだけ起動
npm run build -w apps/2026-chorus         # 1 アプリだけビルド
npm run typecheck                         # 全アプリ (lint / format:check / test / build も同様)
```

アプリのディレクトリに `cd` して `npm run dev` などを実行しても動きます。

### ライブラリ (依存パッケージ)

- **npm workspaces** を使っています。lockfile はルートの `package-lock.json` だけで、
  全アプリが同じバージョンのライブラリを共有します。
- 開発ツール (TypeScript, ESLint, Prettier, Tailwind, drizzle-kit, vitest など) は
  ルートの `package.json` にまとめてあります。
- アプリ固有のライブラリはそのアプリの `package.json` に追加します:
  `npm install <pkg> -w apps/<app>`。

### 共通コード: `packages/shared` (`@kss/shared`)

どのアプリからも `import ... from "@kss/shared/<module>"` で使えます
(各アプリの `next.config.ts` で `transpilePackages` に登録済み)。
`session` / `db` は `@kss/db` の正式スキーマを読むので、それを使うアプリは
`package.json` に `"@kss/db": "*"` を、`transpilePackages` に `"@kss/db"` を足してください
(`scripts/affected-apps.mjs` は依存を推移的にはたどらないため)。

| モジュール                   | 内容                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `@kss/shared/session-cookie` | 共有ログイン cookie の契約 (各アプリの `lib/session-cookie.ts` は再 export)                                               |
| `@kss/shared/session`        | 共有ログインのセッション検証・作成・破棄 (`createSessionApi(db)`。各アプリの `lib/session.ts` が自分の `db` に結び付ける) |
| `@kss/shared/db`             | 遅延生成の Drizzle クライアント (`createDb(schema)`。各アプリの `lib/db.ts` が使う)                                       |
| `@kss/shared/proxy`          | セッション cookie の期限を延ばす `slideSessionCookie` (各アプリの `proxy.ts` が呼ぶ。`matcher` は各アプリ側に残す)        |
| `@kss/shared/user-category`  | ユーザー名からクラスを求める `classOf`                                                                                    |
| `kss-build-changelog` (bin)  | `content/changelog/*.json` → `changelog.generated.json`                                                                   |

### 共有 DB スキーマ: `packages/db` (`@kss/db`)

`appdata` (共有ログイン・備品・伝達など) の**正式な**スキーマとマイグレーションです。
本番に `drizzle-kit migrate` をかけるのはここだけです
(イメージ: `ghcr.io/kss-it-committee/committee/db/migrator`)。

```bash
DATABASE_URL=postgres://placeholder npm run generate -w packages/db   # drizzle/ にマイグレーション生成
```

CI は `db/schema.ts` を変えたのにマイグレーションを生成し忘れた PR を落とします
(`npm run check:migrations -w packages/db`)。各アプリはまだ自分の `db/schema.ts` の
コピーを使っていますが、`import { users } from "@kss/db/schema"` で正式スキーマを
直接使えるようになっています (アプリの `package.json` に `"@kss/db": "*"` を足す)。
委員会サイト (`apps/committee`) は別 DB なので対象外です。

追加するときは `packages/shared/src/` にファイルを置き、`packages/shared/package.json`
の `exports` に 1 行足すだけです。新しいライブラリを別パッケージにしたい場合は
`packages/<name>/` を作れば workspaces が自動で拾います。

## CI / デプロイ

- `.github/workflows/ci.yml` — 変更のあったアプリだけ typecheck / lint / format / test / build。
  パッケージ (`packages/*`) を触るとそれに依存するアプリも対象、ルートの lockfile を触ると全アプリが対象。
  必須チェックは **CI Status**。
- `ci.yml` / `codeql.yml` / `changelog-check.yml` はマージキュー (`merge_group`) でも走ります。
  キューが作る一時ブランチ (main + 先に並んでいる PR + その PR) を検証してから main に入ります。
  必須チェックにするワークフローには `merge_group` が必要です (無いとキューが止まります)。
  イメージを push する `preview-image.yml` はキューでは走らせません。
- `.github/workflows/preview-image.yml` — アプリごとに
  `ghcr.io/kss-it-committee/committee/<app>/preview` を作成 (`sha-<7桁>` / `main` / `pr-<N>`)。
  main では触っていないアプリも `sha-<7桁>` を付け直すので、サーバー
  (2026-server-ansible) は同じイメージ ID を見て入れ替えをスキップします。
  アプリに `Dockerfile.migrator` / `Dockerfile.worker` があれば、同じタグで
  `<app>/migrator` / `<app>/worker` も作ります (2026-chorus と 2026-video の
  マイグレーター、2026-video の動画変換ワーカー)。
- どのアプリが影響を受けるかは `scripts/affected-apps.mjs` が一元的に決めます。
- Docker イメージはリポジトリのルートをコンテキストにしてビルドします:
  `docker build --build-arg APP=2026-sousakuten-info .`
  (chorus だけ `docker build -f apps/2026-chorus/Dockerfile .`)。

## 依存関係の自動更新

- **Renovate** (`renovate.json`): npm と Docker のベースイメージ。毎週月曜朝に
  まとめて PR (非メジャーは 1 本、Next.js / React / vitest はそれぞれ 1 本)。
- **Dependabot** (`.github/dependabot.yml`): GitHub Actions だけ。毎週 1 本にまとめて PR。
- PR にはアプリごとの changelog (`apps/<app>/content/changelog/web-pr-NNNN.json`) が
  自動で追加されます。

## 履歴について

各アプリの履歴は `git filter-repo --to-subdirectory-filter` で `apps/<app>/` 以下に
書き換えて取り込んでいるので、`git log -- apps/<app>` や `git blame` がそのまま使えます
(コミット SHA は旧リポジトリとは異なります)。取り込みのマージコミットには
`Monorepo-Import:` トレーラーが付いていて、changelog の日付計算はこれを見て
元のリポジトリでの追加日を使います。
