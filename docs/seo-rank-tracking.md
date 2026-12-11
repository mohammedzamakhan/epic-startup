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
  or a published website page of the same organization (any other page id is
  refused as `invalid_page`). This is a hint only; a hint to a page deleted
  later shows as no page.
- The ten-keyword cap and "the first keyword is the primary" are checked inside
  the insert itself, and removing the primary hands the role on in the same
  batch, so two tabs at once can neither pass the cap nor leave the list without
  exactly one primary. Removing asks for confirmation.
- Set **the spot your customers search from**: a latitude and longitude
  (latitude -90 to 90, longitude -180 to 180; `0, 0` is refused). Each check
  looks at a 5 by 5 grid of points around it, 1 km apart. Until it is set,
  checks are skipped and the page asks for it.
- **Name on the map** is optional. Results are matched first by the site's
  custom domain when it is live (lower case, without `www.`, on both sides),
  then by this name (default: the organization name): a listing title equal to
  it, then a title that contains it as whole words. Names and titles are
  compared after NFKC, lower case, and punctuation removed; a raw substring
  never matches ("Acme" does not match "Acmeplus"), and a name shorter than
  three characters never matches a title.
- Each check shows the rank at every grid point (1 to 20, or "20+" when the
  business is not in the top 20) with a color legend, and the average, where
  "not found" counts as 21. Screen readers get a summary (average, best, worst
  or how many points are outside the top 20) and a table of every point. The
  last 26 checks are shown per keyword.
- Removing a keyword hides it at once; its history is deleted 90 days later.
  Checks of a live keyword are deleted after 400 days.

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

One run makes at most **20 checks** (`MAX_CHECKS_PER_RUN`) across all
organizations, so it stays within a Worker's time and subrequest limits. Due
keywords past that are counted as `deferred` and stay due: only a completed
check starts a keyword's week, so the next daily run picks them up.

One check of one keyword is one unit of the monthly budget (`SeoUsage`, per UTC
month). Before it calls the provider, a check:

1. claims the keyword by inserting a `running` row, unless the keyword had a
   completed check within the week or another run holds a `running` row younger
   than an hour (counted as `in_progress`);
2. takes one unit of the budget with a conditional upsert that only succeeds
   while `checks` is under the budget.

So two overlapping runs never pay twice for one keyword or go over the budget.
The claim is then finished as `ok` or `failed`. A failed call keeps its unit:
the vendor calls were made. A `running` row older than an hour (a run that died)
no longer blocks the keyword and is not shown; the job deletes it after a day.

A check is recorded as skipped, with a reason shown on the page, when:

- `no_search_center`: the search center is not set;
- `budget_exhausted`: this month's checks are used up (counted, not charged);
- `provider_not_configured`: no rank provider is set up.

A provider error is recorded as `failed` with a coarse reason, shown on the
page, and retried the next day:

- `provider_auth`: HTTP 401 or 403, or a DataForSEO 401xx code (credentials);
- `provider_rate_limited`: HTTP 429 or DataForSEO 40202;
- `provider_timeout`: no answer within 30 seconds;
- `provider_error`: anything else.

Each failure is logged (`seo rank check failed`) with the organization and
keyword ids, the reason, the error class and the status code only, never the
request or the credentials.

The same job deletes keywords removed more than 90 days ago with their checks,
checks older than 400 days, and `running` rows older than a day.

## Provider and environment

The App uses DataForSEO's Google Maps SERP API, one request per grid point, at
most five at a time, when both are set (App only, optional, secrets). After a
failed point no new point starts:

- `SEO_RANK_API_LOGIN`
- `SEO_RANK_API_PASSWORD`

Without them, a local `BASE_URL` uses a built-in mock with stable fake ranks,
and any other deployment skips checks as `provider_not_configured`.

## Data

Control-plane tables, business data only (no customer data):

- `SeoKeyword`: phrase, locale, primary, page hint, soft delete.
- `SeoRankCheck`: one row per check, grid points as JSON, average, status
  (`running`, `ok`, `skipped` or `failed`) and reason. The screen reads the last
  26 rows per keyword without their grids, and the grid of the latest `ok` check
  only.
- `SeoUsage`: checks and skips per organization per month.
- `SeoRankSettings`: the search center and optional business name.

Code: `packages/common/src/seo-keywords.ts` (rules, grid, average) and
`apps/app/app/utils/seo/rank-tracking.server.ts` (storage, provider, job).
