# 2026-web

KSS-IT-Committee の 2026 年度 Web アプリをまとめたモノレポです。
以前は別々のリポジトリでしたが、全履歴ごとここに統合しました。

| ディレクトリ                           | 旧リポジトリ                         | 本番 URL                                        |
| -------------------------------------- | ------------------------------------ | ----------------------------------------------- |
| `apps/event-week-top`                  | 2026-event-week-top                  | https://2026.kss-it.com (共有ログイン `/login`) |
| `apps/sousakuten-equipment-management` | 2026-sousakuten-equipment-management | https://equipment.2026.kss-it.com               |
| `apps/sousakuten-info`                 | 2026-sousakuten-info                 | https://sousakuten-info.2026.kss-it.com         |
| `apps/sousakuten-top`                  | 2026-sousakuten-top                  | https://sousakuten-top.2026.kss-it.com          |
| `apps/taiikusai-top`                   | 2026-taiikusai-top                   | https://taiikusai.2026.kss-it.com               |
| `apps/chorus`                          | 2026-chorus                          | https://chorus.2026.kss-it.com                  |
| `packages/shared`                      | —                                    | 全アプリ共通のライブラリ (`@kss/shared`)        |

## 使い方

```bash
npm ci                                   # ルートで 1 回だけ。node_modules はルートに 1 つ
npm run dev -w apps/sousakuten-info      # 1 アプリだけ起動
npm run build -w apps/chorus             # 1 アプリだけビルド
npm run typecheck                        # 全アプリ (lint / format:check / test / build も同様)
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

| モジュール                   | 内容                                                                        |
| ---------------------------- | --------------------------------------------------------------------------- |
| `@kss/shared/session-cookie` | 共有ログイン cookie の契約 (各アプリの `lib/session-cookie.ts` は再 export) |
| `@kss/shared/user-category`  | ユーザー名からクラスを求める `classOf`                                      |
| `kss-build-changelog` (bin)  | `content/changelog/*.json` → `changelog.generated.json`                     |

追加するときは `packages/shared/src/` にファイルを置き、`packages/shared/package.json`
の `exports` に 1 行足すだけです。新しいライブラリを別パッケージにしたい場合は
`packages/<name>/` を作れば workspaces が自動で拾います。

## CI / デプロイ

- `.github/workflows/ci.yml` — 変更のあったアプリだけ typecheck / lint / format / test / build。
  `packages/` やルートの lockfile を触ると全アプリが対象。必須チェックは **CI Status**。
- `.github/workflows/preview-image.yml` — アプリごとに
  `ghcr.io/kss-it-committee/2026-web/<app>/preview` を作成 (`sha-<7桁>` / `main` / `pr-<N>`)。
  main では触っていないアプリも `sha-<7桁>` を付け直すので、サーバー
  (2026-server-ansible) は同じイメージ ID を見て入れ替えをスキップします。
- どのアプリが影響を受けるかは `scripts/affected-apps.mjs` が一元的に決めます。
- Docker イメージはリポジトリのルートをコンテキストにしてビルドします:
  `docker build --build-arg APP=sousakuten-info .`
  (chorus だけ `docker build -f apps/chorus/Dockerfile .`)。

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
