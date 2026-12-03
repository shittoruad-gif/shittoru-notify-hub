# しっとる 通知ハブ

しっとるの全サービスから、お客様の公式LINEへ通知・レポートを送るための共通の口。

## なぜ必要か
各アプリが直接LINEのチャネルトークンを持つと、お客様が増えるたびに
アプリごと・お客様ごとの設定が必要になり、工数が積み上がる。
宛先の管理をここに寄せることで、各アプリは「どのご契約（code）へ」だけ知っていればよくなる。

## 使い方

宛先の登録（運営）
```
curl -X POST -H "Authorization: Bearer $NOTIFY_API_KEY" -H "Content-Type: application/json" \
  https://<host>/recipients -d '{"code":"SHOP-A1B2","shopName":"◯◯整体院"}'
```

お客様は「しっとる お知らせ」LINEを友だち追加し、コード（SHOP-A1B2）を送るだけで紐づく。

各サービスからの送信
```
curl -X POST -H "Authorization: Bearer $NOTIFY_API_KEY" -H "Content-Type: application/json" \
  https://<host>/notify -d '{"code":"SHOP-A1B2","service":"kuchikomi","text":"...","dedupeKey":"kuchikomi:2026-08"}'
```
`dedupeKey` を渡すと、同じものは二度送らない。

## お客様レポート（週ごと・毎月25日）
共通仕様は `CODE/お客様レポート_仕様.md`。実装は `reports.js`（画面・API・定時）と `report-text.js`（文づくりと検査）。

| 入口 | 認証 | 内容 |
|---|---|---|
| `POST /drafts` | Bearer | 25日の下書きの登録。同じ code+service+period は 409 |
| `POST /reports` | Bearer | LP・広告代行の週のページに1週分を足す。`url` を返す |
| `POST /reports/disable` | Bearer | `{code, service, disabled}` でページを止める／再開 |
| `GET /r/<43文字>` | なし（推測できないURL） | お客様が見る週のページ。noindex |
| `/review` | LINEで届く一度きりリンク | 三上様の確認ページ。送る・まとめて送る・送らない・直す |

- 25日 8:00（日本時間）に未処理の下書きを文にして検査し、三上様のLINEへ確認ページのリンク。26・27日 8:00 に未処理が残っていれば1回ずつ思い出し。自動ではお客様へ送らない。
- 文はAI（`claude-sonnet-5-5`）で整える。鍵が無い・検査に落ちた・1日の上限を超えた・入力に指示のような文がある、ときは決まった文。
- `REPORTS_PAUSED=1` で週のお知らせ（`/notify` の dedupeKey が `<service>:weekly:<月曜>`）・25日の知らせ・送信を止める。
- 履歴は `report_events` 表（本文の全文は残さない）。

試験: `npm test`（LINEとAIはモック。外へは送らない）

## 環境変数
| 変数 | 内容 |
|---|---|
| LINE_TOKEN | お知らせ用チャネルのアクセストークン |
| LINE_SECRET | 同 チャネルシークレット（署名検証） |
| WEBHOOK_PATH | Webhookの受け口パス（推測されない文字列） |
| NOTIFY_API_KEY | 各サービスが送信APIを叩くときの鍵 |
| OWNER_ID | 運営のuserId（登録・失敗の通知先） |
| DB_PATH | SQLiteの置き場所（既定 /app/data/hub.db） |
| PUBLIC_URL | 公開URL（確認ページ・週のページのリンクに使う。https） |
| ADMIN_USER / ADMIN_PASS | 運営画面のBasic認証 |
| ANTHROPIC_API_KEY | 25日の文をAIで整える鍵（無ければ決まった文） |
| REPORTS_PAUSED | 1 で週のお知らせ・25日の知らせ・送信を止める |
| AI_MAX_TOKENS | AI 1件の最大トークン（既定 2000） |
| AI_DAILY_LIMIT | AIを呼ぶ1日の件数の上限（既定 60） |
| REPORT_URL_HOSTS | 報告文に入れてよいURLのドメイン（既定 s-toru.com,moveact.net） |
| REVIEW_LINK_HOURS / REVIEW_SESSION_HOURS | 一度きりリンク／確認ページのログインの有効時間（既定 24 / 8） |

## 通数
プッシュはLINEの配信通数にカウントされる（あいさつ・応答メッセージはカウント外）。
月1回のレポートなら、フリープラン（月200通）で200社まで無料。
