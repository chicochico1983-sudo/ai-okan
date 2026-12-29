# AIおかん

宿題を見守ってほめてくれる、小学生向けの宿題アプリ（仮アプリ）。
自立ポイントがたまると「卒業」できます。

ひらく：https://chicochico1983-sudo.github.io/ai-okan/

- 記録は、使っている人のスマホ（ブラウザ）の中だけに保存されます
- このページのAIの機能は、Claudeの中で開いたときだけ使えます

## Claudeなしの写真チェック（Cloudflare Workers）

- `worker/index.js` … 宿題の写真をAIに見てもらう係。AIへの指示はこの中で作るので、ほかの用途には使えない
- `wrangler.toml` … 設定（使えるページ、1日の回数、モデル）。Worker名は `ai-okan-api`
- APIキーはCloudflareの「Variables and Secrets」に `ANTHROPIC_API_KEY`（シークレット）として入れる。このリポジトリには書かない
- アプリ側は `index.html` の `API_URL` にWorkerのURLを入れると使い始める（空なら使わない）
