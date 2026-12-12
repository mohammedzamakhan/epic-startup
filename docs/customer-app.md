# Branded customer apps: registry, credentials and builds

One organization, one branded build of the customer app (`apps/customer`),
managed by platform admins in Admin, **Customer apps**. This page covers the
registry: the app record, its push credentials, builds and releases, and the
store account facts. Push itself is in `docs/customer-push.md`; universal links
and app links are in its "Deep links" section.

Tracking issue: #722. This page also covers store health and reviews, the
expiring developer account alert, and the website invitations with their tap
counts (Marketing, **Customer app**).

## One source of truth for the app identity

The app's public identity (Apple team ID, iOS bundle ID, Android package,
Android signing fingerprints) is **`Organization.customerApp`**, the binding
Sites serves `apple-app-site-association` and `assetlinks.json` from. The
registry does not copy it:

- `CustomerApp` (control plane, migration `0051_customer_app_registry`) holds
  what only the registry needs: build slug, display name, marketing version,
  status (`draft`, `published`, `archived`), publisher (`platform` or
  `organization`), icon background, store listing text, store links and the
  account snapshot. One row per organization.
- Admin, Customer apps edits the identity fields of that binding, and Admin's
  organization **Customer app** page edits the same binding. Both enforce the
  same two rules (`@repo/common/customer-app-server`):
  - the iOS bundle ID and the Android package are unique across organizations;
  - once the app is published they are frozen (the stores key the listing on
    them). The team ID and fingerprints can still change.
- Creating an app adopts an identity already entered on the organization;
  otherwise it suggests `<reverse brand domain>.<slug>` ids and writes them to
  the binding. Deleting an app keeps the binding (clear it on the organization's
  page).

## Admin, Customer apps

Permission: **`update:customer_app:any`** (system context, granted to the
built-in `admin` role by the migration and `setup-roles`). Every loader and
action checks it first (`customer-apps-guards.test.ts`).

- **Create** from an organization whose website is published and active.
- **Details**: display name, version, ids, team ID, fingerprints, icon
  background, publisher, store links (App Store and Google Play only, https),
  listing text.
- **Push credentials**: the APNs key (`.p8`, key ID, team ID) and the Firebase
  service account JSON. See "Credentials" below.
- **Builds**: start one release for one app (both platforms by default). A build
  already queued, running or succeeded for that release is left alone; a failed
  or cancelled one is retried on the same row under a new build id (`attempts`
  counts), so callbacks of the earlier run cannot touch it. **Cancel build**
  stops waiting for a queued or running build that will never report back; a
  finished build never moves again, whatever a late callback says.
- **Release**: build every draft or published app for one release name. Each app
  is built on its own; one failure does not stop the others, and the report
  lists the failed apps so they are retried alone. A retry starts every platform
  of each app that is not already queued, running or succeeded, so a platform
  that failed before it had a build row is retried too. Admin sends more than
  200 apps in batches; if the App refuses a batch, the later batches are not
  sent and the report shows what the earlier ones started.
- **Store account checks**: record the developer account expiry date and whether
  the store terms, payment terms and our access are in order. The page shows
  pass, warning (expiry within 30 days) or fail with the steps to fix it.
- **Publish, archive or delete**: "Mark as published" once a store lists the app
  (freezes the ids). An unpublished app can be deleted; a published one is
  archived instead. An archived app takes no builds and serves no build config.

Admin reads the registry directly and never selects a ciphertext. Every change
goes to the App's internal route `POST /resources/customer-apps/command`
(`INTERNAL_COMMAND_TOKEN`), because the App holds the encryption key and the
build adapter. Admin audits every successful change (`admin_config_changed`, no
secret in the details).

## Credentials are write-only

- Encrypted with `INTEGRATION_ENCRYPTION_KEY` (AES-256-GCM) in
  `CustomerAppCredential.ciphertext`. Only the validated fields are stored
  (`parseCredentialUpload`); error messages never echo the upload. The key is
  also imported locally before it is stored and when it is checked (a P-256 key
  for APNs, an RSA key for FCM), so a blob that only looks like a key is
  refused. No provider request is made.
- No loader, route or API returns a credential. Readers get `set` and
  `uploadedAt` (`listCredentialStatuses`). The only function that decrypts is
  `checkStoredCredential`, which answers yes or no ("Check it still works").
- Nothing sends with them yet: customer push goes through Expo's push service,
  which holds its own copies. They are kept for the build pipeline and for a
  direct sender later.

## Build pipeline

A build is a recorded job plus status callbacks. Nothing in the App submits to a
store.

- With `CUSTOMER_APP_BUILD_REPO`, `CUSTOMER_APP_BUILD_WORKFLOW` and
  `CUSTOMER_APP_BUILD_TOKEN` set (optional `CUSTOMER_APP_BUILD_REF`, default
  `main`), starting a build dispatches that GitHub Actions workflow with the
  inputs `tenant`, `release`, `platform`, `build_id`, `config_url`,
  `callback_url` and `callback_token`. Without them the build is only recorded
  (`queued`, `dispatchedAt` empty); starting the same release again once the
  workflow is configured dispatches it. A build already dispatched is never
  dispatched twice, and when one platform is refused the start reports that
  platform while the other one builds.
- `GET /resources/customer-app/config?slug=<slug>` answers the fields
  `tenants/<slug>.json` holds (name, bundle ID, package, version, endpoints,
  site binding, `appLinks`), from the registry and the binding. Only the
  organization's own region endpoint is filled, and the region at build time is
  recorded: Admin shows "Rebuild needed" after a region change.
- `POST /resources/customer-app/build-callback` with
  `{ buildId, status, externalBuildId?, logUrl?, error? }`. A finished build
  never moves back; a log link is kept only when it is https on `expo.dev` or
  the configured repository's `actions/` pages.
- `npm run tenant -w customer -- --tenant <slug> --registry --registry-url <app origin>`
  reads the config with `CUSTOMER_APP_PIPELINE_TOKEN` from the environment and
  writes `apps/customer/tenants/generated/<slug>/tenant.json`, which
  `app.config.ts` prefers over the committed `tenants/<slug>.json`.

### Pipeline authentication

`CUSTOMER_APP_PIPELINE_TOKEN` (App only, at least 32 characters) is the
pipeline's own secret, so a leaked CI credential cannot reach cron, provisioning
or Admin commands:

- config reads use `Authorization: Bearer <pipeline token>`;
- each callback uses
  `Authorization: Bearer <HMAC-SHA256(pipeline token, "customer-app-build:v1:<buildId>")>`
  with the same id in `X-Customer-App-Build-Id` and the body, so a callback
  token is good for one build only.

The App refuses the token (401 on both routes) when it is shorter than 32
characters, equal to `INTERNAL_COMMAND_TOKEN` or `CUSTOMER_APP_BUILD_TOKEN`, or
a documented placeholder on a production deploy. `launch:setup` generates it.

**Rotating the token.** Put the new value in `CUSTOMER_APP_PIPELINE_TOKEN` and
the old one in `CUSTOMER_APP_PIPELINE_TOKEN_PREVIOUS` (same rules), then give
the pipeline the new value. Both are accepted on both routes, so builds that
were dispatched with the old value still report back; new builds get callback
tokens from the new one. Remove the previous value once those builds finished.
After a leak, do not keep the old value. Instead:

1. Revoke: set the new `CUSTOMER_APP_PIPELINE_TOKEN`, leave
   `CUSTOMER_APP_PIPELINE_TOKEN_PREVIOUS` empty, and give the pipeline the new
   value. Callbacks signed with the old value now answer 401, so builds still in
   flight stay queued or running.
2. Cancel the stuck builds in Admin, Customer apps, the app, Builds: **Cancel
   build** on each queued or running build (it becomes `cancelled`, error
   `cancelled_by_admin`). Stop the matching pipeline runs too.
3. Retry: **Retry** on the build (or the release). The retry runs under a new
   build id with a callback token from the new value; a late callback of the
   cancelled run finds nothing to change.

## Store health and reviews

Once a day the `customer-app-health` job (jobs-cron, `0 3 * * *`) reads each
draft or published app with an identity from the **public** store pages: the
Apple lookup and reviews feed by bundle id, and the Google Play listing by
package name. No store account credentials are used.

- One row per app and store in `CustomerAppStoreHealth`: status (`unknown`,
  `live`, `removed`), version, rating (`ratingX100`), rating count,
  `lastCheckedAt`, `lastSuccessAt`, `lastError`.
- **Store country.** The organization's data region picks the catalog: `ksa`
  reads the Saudi App Store (`country=sa`) and Google Play with `gl=SA`; every
  other region reads `us`. Apps are often listed only in their home country.
  Each health row records the country it was read in (`country`). A row for
  another country than the organization's current region is never read (invite,
  Marketing, Admin, auto-publish) and is dropped after a region change and at
  the start of every refresh, decided per row, so a failed cleanup is finished
  by the retry or the next refresh. A read in flight for the old region writes
  nothing and cannot publish (the health, review and publish writes check the
  region).
- A store that cannot be reached, answers with a page we cannot read (for
  example a consent page), or does not list the app (`not_found`) keeps its last
  known state: only `lastCheckedAt` and `lastError` change. A miss is **never**
  turned into `removed`: a country catalog, a regional listing and a short
  outage look the same from a public page, and `removed` would hide the store
  from the website. Admin shows `not_found`; if the app really left the store,
  clear its store link in Admin, which hides it from the website.
- Health describes one app at one listing. Changing a draft's bundle id or
  package drops that store's health and reviews; changing a store link drops
  that store's health. The deletes commit in the same batch as the new ids or
  link, so no reader sees a new link beside the old health. The store is read
  again and shows on the website only once it is live. A Google Play link must
  name the app's own package (`store_url_mismatch` otherwise). Automatic
  publishing checks, in the publish write itself, that the binding and store
  links are still the ones the stores were read with; otherwise the app stays a
  draft and the next read decides. Admin's "Mark as published" has no such
  check. Every health and review write is an `INSERT ... SELECT ... WHERE` that
  applies only while the binding, the store links and the data region are what
  the read used, so a read that was in flight during a change never writes stale
  health back. An older read that finishes after a newer one changes nothing
  (`lastCheckedAt` only moves forward).
- A save that changes the ids or the links commits only while the stored binding
  (and, when it sets links, the stored links) are still the ones it read: what
  it drops is computed from them, so a save that raced another is refused
  (`identity_changed`, `store_links_changed`, or "changed" on Admin's
  organization page) instead of restoring old values beside new health. In that
  batch the deletes and the registry update come before the binding write and
  carry its conditions, so they apply exactly when it does (never "the stored
  ids are now ours", which another save of the same ids also matches).
- A saved App Store link must be this app's listing: it needs the numeric
  `id<digits>` (`app_store_link_without_id` on save otherwise), and when that id
  differs from the lookup's `trackId`, or a link reaching the adapter has none,
  the read is `not_found` (last state kept), never live. A link saved before ids
  were required is ignored when read back (Admin shows the field empty, the
  website hides the App Store, and no stored health counts for it) until a link
  with an id is saved.
- Play counts as live only when the page's `<link rel="canonical">` href is the
  package's own details URL, and a saved Play link must open that package
  (`not_found` otherwise). Apple result rows that are not results are a
  `bad_response`; reviews without a date are skipped.
- Only a store read failure is an outage (`lastError`). A database error while
  saving reaches the job, which counts the app as failed.
- Reviews go to `CustomerAppStoreReview` (unique per app, store and store review
  id), at most 200 per app; older ones are pruned.
- A store is checked at most once every 23 hours, and one run reads at most 50
  apps (the oldest first); the rest wait for the next run.
- **Auto publish.** The first time a store whose link is on record lists the app
  as live, a draft app is marked published through the same guarded
  `markCustomerAppPublished` as Admin's **Mark as published**, which stays
  available. The site cache is purged when the set of live stores changes.
- Admin shows the version and rating per store in the list, and the status, last
  check, last error and latest 20 reviews on the app page, with **Check the
  stores now** (the `store-health` command intent, forced).
- Adapters: `StoreAdapter` in `utils/customer-apps/adapters.server.ts`, live
  `PublicStoreAdapter`, `MockStoreAdapter` for tests and `CUSTOMER_APP_MOCK`.

## Expiring developer account alert

For apps published under the organization's own developer account
(`publisher = 'organization'`) with `customer_app.enabled` on, the same daily
job sends one alert 30 days and one 7 days before the developer account expires,
and one once it has expired. Recipients are the members who can update settings;
each gets an App bell notification (types `customer-app-expiring-30`,
`customer-app-expiring-7`, `customer-app-expired`, opening Marketing, Customer
app) and an email. The notification row's unique key
(`developer_account:<threshold>:<expiry date>`) makes each alert send once, and
a renewed date starts over. Admin keeps its "Account needs attention" badge. One
run makes at most 100 new claims (alerts nobody was told about yet go first;
members already told are skipped and do not count); the rest wait for the next
day. A failed email releases its claim, is counted as `sendFailed` (the job then
reports `success: false`) and is sent again on the next run. Recipients are the
first 20 members who can update settings, the same cap as the domain alerts.
Apps the platform publishes get no alert: the platform team renews.

## Website invitations and tap counts

Marketing, **Customer app** (behind `customer_app.enabled`; reading needs
`read:settings:any`, changing needs `update:settings:any`) shows the stores, the
account checks, the invitation switches and the taps of the last 30 days.

- Invitations show **only stores where the app is live** (link on record and
  status `live`), and nothing at all until one is.
- **Phone banner** (switch, custom text up to 90 characters): phones only, from
  the second visit, never inside the app's web view (user agent token
  `BrandedCustomerApp` or `?inapp=1`), hidden for 30 days when dismissed. All of
  it is browser `localStorage` (`site:app-invite:*`); no cookie.
- **Website footer** (switch): a section above the site footer.
- **Page section**: the `app` website block ("Get the app"), addable in Website,
  Pages while the flag is on.
- **`/get-app?p=<placement>&store=<store>`** on the site redirects (302, not
  cached) to the store listing when that store is live, and otherwise shows a
  page with every live store and a QR code. Without a live app it is a 404.
- **Print shop**: a print's QR code with the site target and the path
  `/get-app?p=print` counts as the `print` placement. No print code changes.
- **Taps**: Sites SSR posts `{ slug | host, placement, store }` to
  `POST /resources/sites/app-tap` after it has sent the redirect (`waitUntil`),
  so the visitor never waits for the count. Prefetches, `HEAD` requests,
  crawlers and link previews are redirected but not counted. The caller is the
  Sites server, so the limit is keyed by the resolved organization
  (`SITES_APP_TAP_RATE_LIMIT`, 600 a minute), not by address; abuse can only
  inflate that organization's own counts. Bodies over 2 KB are refused before
  any lookup. The App counts only a live store, and the banner and footer only
  while switched on. `CustomerAppTap` holds a daily count per app, placement and
  store; nothing about the visitor is stored. Counts older than 400 days are
  pruned by the daily job.
- The invite rides on the cached site payload (`customerAppInvite`). Changing
  the switches and live stores purges it; turning `customer_app.enabled` off in
  Admin takes effect when the cache expires (24 hours) or the site is next
  published.

Order confirmation and receipt email placements from the source fork are not
ported: this template has no order flow for them.

## Readiness for regional nodes

`GET /resources/customer-app/summary?orgId=<id>` (`INTERNAL_COMMAND_TOKEN`)
answers `customer_app.enabled` and, for a non-archived app, its display name,
status, whether an identity is set and whether each platform's push credential
is set. Never a credential, a build or an account fact.

## Flags

`customer_app.enabled` is a plain organization flag (seeded `false` at system
level by the migration), not a registered module: it has no plan, no
sub-features. It gates the summary, Marketing, Customer app (and its sidebar
entry), the website invitations, the `app` page block and the expiry alerts.
Turn it on per organization in Admin, Feature Flags.

## Local development and tests

- `CUSTOMER_APP_MOCK=true` (or `MOCKS=true`) with a local `BASE_URL` uses an
  in-memory build pipeline; it is ignored with a public `BASE_URL`.
- Tests inject `MockBuildAdapter` with `setCustomerAppAdapters`; the GitHub
  adapter is tested with an injected `fetch`. No test calls a third party.
- Tests: `apps/app/app/utils/customer-apps/*.test.ts`,
  `apps/app/app/routes/resources+/customer-apps.routes.test.ts`,
  `apps/admin/app/routes/_admin+/customer-apps.test.ts`,
  `apps/admin/app/routes/_admin+/organizations+/$organizationId_+/customer-app.server.test.ts`,
  `packages/common/src/customer-app.test.ts`,
  `packages/common/src/customer-app-invites.test.ts`,
  `apps/app/app/routes/resources+/sites.app-tap.test.ts`,
  `apps/app/app/routes/_app+/$orgSlug_+/marketing+/customer-app.test.ts`,
  `apps/sites/src/lib/app-invite.test.ts`.

## Deploy

1. Apply migrations `0051_customer_app_registry` and
   `0052_customer_app_store_health` (D1).
2. Set `CUSTOMER_APP_PIPELINE_TOKEN` on the App Worker (and give the same value
   to the build pipeline). Optionally set the `CUSTOMER_APP_BUILD_*` values.
3. Deploy App, then Admin, then jobs-cron (it adds the daily
   `/resources/jobs/customer-app-health` call) and Sites.
