# Japan Product Recalls (Consumer Affairs Agency)

Get structured Japanese product recall, free repair, refund, exchange and safety notices from the Consumer Affairs Agency's recall site. The actor is independently maintained.

- **EC and marketplace compliance** teams can screen listings for affected products and models.
- **Retail buyers** can check recall notices against purchased stock and lot codes.
- **Insurers** can track reported hazards and affected products.
- **AI agents** can read machine-readable notices with a link to each original record.

## Input

| Field | Default | Behavior |
| --- | --- | --- |
| `categories` | `[]` | An empty array reads the site's new registrations list. Choose one or more categories to search the corresponding category listings. |
| `keywords` | `[]` | Keep notices whose listing title contains any of these strings. |
| `dateFrom` | Omitted | Include the specified Japan local date and later, using `YYYY-MM-DD`. |
| `fetchDetails` | `true` | Fetch each matched notice for reasons, affected models, sale dates and links. Set to `false` for listing fields only. |
| `maxItems` | `100` | Maximum dataset records per run, from 1 to 5000. |
| `requestIntervalMs` | `3000` | Minimum interval between HTTP requests, including retries. The minimum setting is 2000 ms. |
| `onlyNew` | `false` | Remember successful outputs and carry pending notices over to the next run. |
| `stateKey` | `default` | Use a key of 1–50 ASCII letters, digits, hyphens or underscores for each monitoring schedule and filter set. |

The categories are 食料品, 家電製品, 住居品, 文具・娯楽用品, 光熱水品, 被服品, 保健衛生品, 車両・乗り物, 建物・設備 and その他.

```json
{
  "categories": ["家電製品"],
  "keywords": ["バッテリー", "充電器"],
  "dateFrom": "2026-01-01",
  "maxItems": 25
}
```

For monitoring, set `onlyNew` to `true` and reuse the same `stateKey` in later runs. The first run outputs existing matches. The `japan-product-recalls-state` store keeps up to 20,000 seen IDs and 10,000 pending notices per key. Failed notices left in the pending queue are eligible again in subsequent runs, with up to five consecutive failed runs retained. Schedule runs with the same key so they do not overlap.

When the pay-per-event spending limit is reached, the run stops with a warning. Unsaved notices already found stay pending for the next monitoring run, which also looks for matches in the listings again.

## Output

One dataset row per recall, identified by `recallId`. Use `url` and `source` to trace each record to the original notice.

| Fields | Description |
| --- | --- |
| `recallId`, `url`, `source` | Original notice ID, CAA detail URL and source name. |
| `registeredDate`, `category`, `title` | The listing's publication date in ISO date format, category and title. |
| `company`, `product`, `recallType` | Business and product names and the announced action, when available. |
| `reason`, `hazard`, `severity` | Reported reason, hazard and severity, when stated. |
| `targetDetails`, `salesPeriod` | Affected models, lots, JAN codes and sales periods as published. |
| `contactOrganization` | Company or identifiable business contact department. Individual contact details, phone numbers and email addresses are excluded. |
| `companyNoticeUrl`, `attachments` | Links to a company notice and listed attachment URLs, when available. |

Missing values are `null`. Attachments are an array, empty when the notice has no eligible links. Company and attachment links are returned as URLs and only the CAA listing and detail pages are fetched.

## Local development

```sh
npm ci
npm test
apify run --input '{"maxItems":3}'
apify run --input '{"categories":["家電製品"],"maxItems":3}'
```

The tests use trimmed excerpts from the CAA home, listing and detail pages. The actor requests the published category or new registrations URL, then uses the public results form for pagination. It applies title and publication-date filters locally.

## Data attribution

Source material comes from the Consumer Affairs Agency Recall Information Site. This actor extracts and restructures the data. Cite the original `url` for each reused notice and identify the actor's processing if you redistribute the output. Data use is subject to the Recall Information Site's copyright policy and the Public Data License 1.0. [Recall site](https://www.recall.caa.go.jp/), [Recall site terms](https://www.recall.caa.go.jp/about/index.php), [CAA terms of use](https://www.caa.go.jp/terms_of_use/), [Public Data License 1.0](https://www.digital.go.jp/resources/open_data/public_data_license_v1.0)

## 日本語概要

消費者庁リコール情報サイトの回収・交換・返金・無償修理・注意喚起のお知らせを、掲載日やカテゴリー、商品名、対象ロットなどの項目に整理します。EC モールの出品確認、小売の仕入れ・在庫点検、保険会社の事故情報調査、AI エージェントによる情報収集に利用できます。連絡先は事業者名や窓口名に限ります。

出典は消費者庁リコール情報サイトです。各レコードの `url` で原文を参照できます。本 Actor が公開情報を加工して作成したデータです。 [リコール情報サイトの利用条件](https://www.recall.caa.go.jp/about/index.php)
