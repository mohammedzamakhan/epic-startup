# Customer app push notifications and deep links

Push for the tenant customer app (`apps/customer`). Operator push (App and
`apps/mobile`) is a separate system with its own registry in the control plane;
see `apps/app/app/utils/push/`.

## Where the data lives

A push token is a delivery address tied to a person, so it is customer data and
follows the same residency rule as everything else the customer app stores
(`docs/tenant-data-residency.md`):

- The **device registry and the sender are in the regional tenant-api** and the
  regional per-organization SQLite (`customer_push_devices`,
  `customer_push_preferences`, migration `0030_customer_push`). Nothing is
  stored in, or proxied through, the US control plane.
- The app calls tenant-api **directly** with the customer's access token
  (`/push/*`). Sites is not involved.
- A push **payload** passes through Apple, Google and Expo, so it carries only a
  title, a short body, a kind (`service` or `marketing`), an opaque message id
  and a site path. `customerPushPayloadSchema` (`@repo/common/push`) is strict:
  there is no field for a name, phone number, email or any other personal data,
  and an absolute link is refused.
- Person erasure deletes both tables (`person-erasure-service.ts`); the schema
  guard in `person-erasure-pii-columns.test.ts` fails for a new `customer_id`
  table that is not handled.

## Routes (customer token, rate limited)

| Route                      | What it does                                                                        |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `GET /push/preferences`    | `{ available: false }` when this node has push off, else `{ available, marketing }` |
| `PUT /push/preferences`    | `{ marketing: boolean }`. Marketing is opt-in and off by default                    |
| `POST /push/devices`       | Registers this phone `{ token, platform, locale }`; one row per token, max 5 phones |
| `DELETE /push/devices/:id` | Removes the caller's own device (works even when push is switched off)              |

A token is unique: signing in as someone else on the same phone moves the row,
so the previous customer stops receiving pushes on it.

## Sending

`sendCustomerPush(db, customerId, payload)` in
`apps/tenant-api/src/services/customer-push.ts` is the one entry point. No route
exposes it to a client; a feature that wants to notify a customer (a booking
reminder, a campaign step, an operator action) calls it from inside tenant-api.

- `service` messages need only a registered device.
- `marketing` messages also need the customer's opt-in, otherwise the call
  returns `skipped / no_marketing_consent`.
- Devices the provider reports as gone (`DeviceNotRegistered`) are deleted.
- The provider is Expo's push service (`ExpoPushProvider` in
  `@repo/common/expo-push`, shared with operator push). Tests install
  `MockPushProvider` with `setCustomerPushProvider`.

The first caller is the journey **Send Push** step (`action_push`, App >
Marketing > Automations). It sends as `marketing` with the step execution id as
the message id. The title (80 characters at most), message (240) and optional
site path are sent exactly as written. The editor, the journey schema
(`actionPushNodeDataSchema` in `packages/tenant-db/src/types/journey.ts`) and
tenant-api all refuse merge tags, so no placeholder is ever filled with customer
data. They cannot tell what an operator types, though: the title, message and
path pass through Apple, Google and Expo, so operators must not enter personal
data in any of them. An empty path opens the app without asking it to go
anywhere. Push uses its own opt-in, not the email or text subscription.

A step that sends nothing because of one of these is recorded as `skipped` with
`skipReason` `no_consent` (marketing notifications off), `no_device` or
`push_disabled` (the switches below), and the journey goes on. When the push
service refuses every device, the step is `failed` (502) and the workflow may
retry it, since nothing was sent. A delivered step writes a `marketing_messages`
row with channel `push`. A connection that drops mid-send, or an answer that
times out or cannot be read, is recorded as an unknown outcome and never sent
again.

Broadcasts (App > Marketing > Broadcasts) have a **Push** channel too. The
campaign's subject is the title (80 characters at most), its content the message
(240), and `push_path` an optional site page (tenant migration 0040). The
audience is customers with marketing notifications on and at least one
registered phone (`loadPushAudience`); the verified/unverified and loyalty rules
narrow it as for any broadcast. Each recipient goes through `sendCustomerPush`
as `marketing`, which re-checks the opt-in, and a skip cancels that recipient's
row. When push is switched off on the node before the dispatch starts, the
campaign fails before anyone is reached. When it is switched off during a
dispatch, the customers already reached keep their notification, the rest are
`Cancelled`, and the campaign finishes `Completed`. A stored push that is not
sendable (no title or message, or a merge tag) also fails the campaign before
anyone is reached. The operator routes refuse merge tags, longer text and a path
that is not a page of the site (`invalid_push_path`) on every save; there is no
test send and no re-send to non-openers for push. Platform (Admin) broadcasts
stay email and SMS.

## Switches (tenant-api environment)

- `PUSH_ENABLED` (default on): `false`, `0`, `off` or `no` registers no device
  and sends nothing. Read on every call, so no restart is needed.
- `PUSH_KSA_APPROVED` (default `false`): the **KSA node stays off** until this
  is `true`. The token is visible to US services (Expo, Apple, Google), so
  sending to a KSA customer's phone needs legal sign-off first. Ignored on the
  US node.
- `EXPO_ACCESS_TOKEN` (optional): needed only if "Enhanced Security for Push
  Notifications" is on for the Expo project.

When a node has push off, `GET /push/preferences` answers `available: false` and
the app hides its notification settings.

## The app

- `lib/push/notifications.ts` is the only file that touches `expo-notifications`
  (loaded on first use), behind `NotificationsAdapter`; tests install a fake.
- `PushManager` asks the system, registers the token, re-registers on launch
  when notifications are already allowed (a token can change) and removes the
  device on sign-out. The profile screen removes the device **before** the
  session ends, because the call needs the customer's token. A session that
  expires on its own (or is revoked) cannot remove its device: the hourly tick
  (`pruneSignedOutDevices`, from the staff-tick housekeeping) forgets the
  devices of a customer with no live refresh token (unrevoked, unrotated,
  unexpired) once they are over an hour old. A customer still signed in on
  another phone keeps every device, since devices are per customer, not per
  session; there the next send to a dead token deletes it, and the next customer
  to **register** the phone takes the row over.
- The profile screen shows **Notifications**: a "Turn on notifications" button,
  then a separate "Send me offers and news" switch (off by default).
- White-label builds need an Expo project id for tokens: set `easProjectId` in
  `tenants/<slug>.json` (it becomes `extra.eas.projectId`). Without one the
  phone cannot get a token and the app simply does not register.

## Accepted risks and follow-ups

- **Token takeover.** A token is not secret, and registering it moves the row to
  the caller (needed for a phone that changes hands). Tokens are high entropy,
  and payloads have no field for personal data and refuse merge tags (though
  operator-written text is sent as typed; see above). Still, someone who learns
  a token could redirect that phone's service messages. A signed registration
  nonce, or notifying the previous owner on takeover, is a follow-up.
- **Failed removal on sign-out** leaves the device registered until the customer
  is signed out everywhere (the hourly prune), Expo refuses the token, or the
  next customer on that phone registers it. A "pending removal" retry, and
  linking a device to the session that registered it (so one phone's expiry does
  not wait for the others), are follow-ups.
- **Consent history.** `customer_push_preferences` keeps the current opt-in and
  when it changed, not an append-only log; a consent log shared with the
  email/SMS model is a follow-up.
- **Retries and receipts.** `sendCustomerPush` does not retry and nothing polls
  Expo receipts yet; callers own retries.
- **Rate limit** is per node address, as for the other customer routes.

## Deep links and tapping a push

A push carries a **site path** such as `/profile`, never an address. The app
builds the destination from the site it is bound to, so a push cannot lead to
another host (`lib/push/tap.ts`):

- a path the app has a screen for (today `/profile`) opens that screen;
- any other path opens that page of the customer's own site in the browser;
- no path, or an invalid one, opens the app where it is.

`PushLifecycle` (mounted in the signed-in tabs) handles a tap from a cold start
and while the app runs, once per message id.

The app's URL scheme (`tenant-<slug>://profile`) opens screens through
expo-router.

### Universal links and app links

An `https://` link to a screen the app has (today `/profile`, with or without a
site language prefix such as `/ar/profile`) opens the app when it is installed;
every other link keeps opening the website. Three parts:

1. **Admin, organization, Customer app**: a platform admin enters the build's
   public identity (Apple team ID, iOS bundle ID, Android package, Android
   SHA-256 signing fingerprints, including the Play app signing key). It is
   stored as `Organization.customerApp` (`customerAppBindingSchema` in
   `@repo/common/customer-app`), audited, and sent to Sites with the site.
   Admin, Customer apps edits the same binding (one source of truth): the bundle
   ID and package are unique across organizations and frozen once the registry
   app is published. See `docs/customer-app.md`.
2. **Sites** serves `/.well-known/apple-app-site-association` and
   `/.well-known/assetlinks.json` from it (`src/lib/app-association.ts`). They
   claim only `customerAppLinkPaths()`. A host with no site, no identity, or no
   identity for that platform answers 404; a failed site lookup answers 503 so
   phones do not cache a miss. The files are cached for an hour.
3. **The build**: `"appLinks": true` in `tenants/<slug>.json` adds
   `applinks:<site host>` (iOS Associated Domains) and verified Android intent
   filters for the same paths. Turn it on only once the App ID has the
   Associated Domains capability and step 1 is done. `app/+native-intent.tsx`
   drops the language prefix so `/ar/profile` opens the profile screen.

The site host is the one in `site.origin`. A custom domain added later needs a
new build that claims it.

The claimed paths live in three places that must agree:
`CUSTOMER_APP_SCREEN_PATHS` (`@repo/common/customer-app`), `APP_SCREENS`
(`lib/push/tap.ts`) and `APP_LINK_SCREENS` (`app.config.ts`). The app imports no
workspace package.

## Not included

Order, booking and loyalty pushes and per-category preferences beyond
service/marketing belong to the features that own those events. Platform (Admin)
automations have no push step: operators have no customer app.
