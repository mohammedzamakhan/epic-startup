# Keyword rank tracking

Website, SEO, Keywords (`/<org>/website/seo/keywords`) shows where a business
shows up in Google's map results for the searches it cares about, checked once a
week.

## For operators

- Add up to **ten keywords** per organization. The first one is the **primary**;
  you can make any other keyword primary, and there is always exactly one. A
  keyword is stored lower-cased with single spaces, 2 to 80 characters, and a
  duplicate is refused. A keyword with Arabic letters is checked in Arabic, any
  other in English.
- Optionally link a keyword to the page that should rank for it: the home page
  or a published website page. This is a hint only.
- Set **the spot your customers search from**: a latitude and longitude
  (latitude -90 to 90, longitude -180 to 180; `0, 0` is refused). Each check
  looks at a 5 by 5 grid of points around it, 1 km apart. Until it is set,
  checks are skipped and the page asks for it.
- **Name on the map** is optional. Results are matched by this name (default:
  the organization name) or by the site's custom domain when it is live.
- Each check shows the rank at every grid point (1 to 20, or "20+" when the
  business is not in the top 20) and the average, where "not found" counts
  as 21. The last 26 checks are kept on the screen.
- Removing a keyword hides it at once; its history is deleted 90 days later.

## Flags

| Flag                | Default | Meaning                                                        |
| ------------------- | ------- | -------------------------------------------------------------- |
| `seo.rank_tracking` | off     | Shows the Keywords page and the link on the SEO tab; runs jobs |
| `seo.rank_budget`   | 50      | Optional number: checks an organization may run per month      |

The page is a 404 while `seo.rank_tracking` is off. Reading needs
`read:website:any`; changing needs `update:website:any`. Migration
`0050_seo_rank_tracking` seeds the system flag as `false`.

## Checks and budget

`POST /resources/jobs/seo-rank-check` (jobs-cron, daily on the shared
`0 3 * * *` trigger, `INTERNAL_COMMAND_TOKEN`) checks every keyword that was
never checked or was last checked a week ago, for active organizations with the
flag on, primary keyword first. A new keyword gets its first result the next
day. The route answers with counts only.

One check of one keyword is one unit of the monthly budget (`SeoUsage`, per UTC
month). A check is recorded as skipped, with a reason shown on the page, when:

- `no_search_center`: the search center is not set;
- `budget_exhausted`: this month's checks are used up (counted, not charged);
- `provider_not_configured`: no rank provider is set up.

A provider error is recorded as `failed` and retried the next week.

The same job deletes keywords removed more than 90 days ago, with their checks.

## Provider and environment

The App uses DataForSEO's Google Maps SERP API, one request per grid point, when
both are set (App only, optional, secrets):

- `SEO_RANK_API_LOGIN`
- `SEO_RANK_API_PASSWORD`

Without them, a local `BASE_URL` uses a built-in mock with stable fake ranks,
and any other deployment skips checks as `provider_not_configured`.

## Data

Control-plane tables, business data only (no customer data):

- `SeoKeyword`: phrase, locale, primary, page hint, soft delete.
- `SeoRankCheck`: one row per check, grid points as JSON, average, status.
- `SeoUsage`: checks and skips per organization per month.
- `SeoRankSettings`: the search center and optional business name.

Code: `packages/common/src/seo-keywords.ts` (rules, grid, average) and
`apps/app/app/utils/seo/rank-tracking.server.ts` (storage, provider, job).
