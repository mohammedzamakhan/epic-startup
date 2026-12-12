# Media photo tools: focal point and photo quality

Two tools in Media (the organization's media library) help operators get good
crops and spot weak photos. Both work on `OrganizationMediaAsset` in the control
plane: business media only, no customer data.

| Piece                                              | Where                                                                                    |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Focal point math, crop URLs, `object-position`     | `packages/common/src/image-focal.ts`                                                     |
| Quality vocabulary, thresholds, model-output check | `packages/common/src/photo-quality.ts`                                                   |
| Scoring job, analyzer adapter, mock, sweep         | `apps/app/app/utils/media/photo-quality.server.ts`                                       |
| Job route                                          | `apps/app/app/routes/resources+/jobs.photo-quality.ts`                                   |
| Workflow                                           | `apps/jobs-cron/src/photo-quality-workflow.ts`                                           |
| UI                                                 | `apps/app/app/components/media-library/focal-point-editor.tsx`, `photo-quality-info.tsx` |

## Focal point

`OrganizationMediaAsset.focalX` / `focalY` hold the point that matters, 0 to 1
from the top left. Null is the centre, so photos nobody touched keep centre
crops. Operators set it in Media, photo details, **Crop focus**: click or drag
on the photo, use the arrow keys, or the two labelled sliders; three previews
(square, card, banner) show the effect live. Saving (`intent=set-focal`, needs
`update:media:any`) changes only the point. It bumps `updatedAt`, which is part
of every photo URL, and purges the site cache, so nothing is uploaded again.
Choosing the exact centre, or **Reset to centre**, stores null.

Where it is applied:

- `/resources/images`: a `fit=cover` crop passes the point to Cloudflare Images
  as `gravity`. A library image (`mediaId=`) uses its own point unless the URL
  names one (`fp=x,y`). The Node dev path does not crop by gravity.
- Media library grid and the media picker: thumbnails use `object-position` from
  the point.

Replacing or editing an image clears its point (a new picture).

Not yet applied: website blocks on Sites render library photos with
`object-cover` from a plain URL, without the point. Carrying the point into
published website content is a follow-up.

## Photo quality

Flag `media.photo_quality` (default off; `0053_media_photo_quality` seeds the
system row as `false`). While it is on, every ready image a person put in the
library (`source` `library` or `ai-studio`; never notes, chat or other
attachments) gets a 0 to 100 score and issues from a fixed list: `too_dark`,
`blurry`, `subject_cut_off`, `low_resolution`. The score is advisory: it never
blocks saving or publishing.

- A short side under 800 px is `low_resolution` without any model, caps the
  score at 49, and such a photo is not sent to the model.
- A model answer that does not parse leaves the photo unscored (no penalty) and
  is retried once (`qualityAttempts`).
- 200 model analyses per organization per rolling day (`checkRateLimit`, scope
  `photo-quality`). One analysis is spent before each model request, so a failed
  request (a timeout, a provider error, an answer that does not parse) still
  uses it, and its retry spends another. The SDK's own retries are off
  (`maxRetries: 0`), so one analysis is never more than one request. Once the
  limit is reached a batch claims only small photos (judged without the model)
  and still scores them; a big photo whose spend fails gives its claim back and
  the rest of the batch goes on. The job answers `limited: true`, and big photos
  wait for the next day's budget.
- While a photo waits, its details say why: in the queue, scoring not set up (no
  model key, so only small photos are checked), or today's checks used up. A
  small photo always says "in the queue": it needs no model.
- Without `GOOGLE_GENERATIVE_AI_API_KEY` only small photos are flagged; bigger
  ones stay waiting, so adding a key later scores them. A file that cannot be
  read counts as a failed attempt either way, so after two it stops being
  picked.
- Replacing or editing an image resets its score.
- Media shows a score badge on each card, a **Needs a better photo** filter
  (`?quality=weak`: under 50, or too small), and the score and issues in photo
  details. **Fix in photo studio** opens the studio on that photo with the
  issues as chips and the studio's "Extra direction" filled in. The same works
  as a link: `/:org/media?studio=<assetId>&issues=too_dark,blurry`.

### Background job

Uploads and replaces wake `PhotoQualityWorkflow` in jobs-cron after the response
(`runAfterResponse`, so an upload never waits on it):
`POST /workflows/photo-quality/start` with `{ organizationId }`. The workflow
calls `POST /resources/jobs/photo-quality` (internal token) in batches, 20
seconds apart, at most 24 batches.

- A batch is 6 photos, 3 at a time; a read gives up after 15 seconds and a model
  call after 25, so a batch ends within 90 seconds, below the workflow's
  120-second wait (`PHOTO_QUALITY_BATCH_WORST_CASE_MS` and
  `PHOTO_QUALITY_JOB_TIMEOUT_MS` in `@repo/common/photo-quality`, checked by a
  test).
- Each batch claims its photos (`qualityClaimedAt`, ten-minute lease, far above
  a batch's worst case), only on the file it selected, so two instances never
  pay the model for the same photo and a file replaced before the claim costs
  nothing. A score is written only while the claim is still the batch's own and
  the file is the one it read; otherwise the claim is given back.
- The workflow's instance id covers a 10-minute window, so a start inside the
  window joins it even after its work ran out. When the work runs out (or after
  23 batches) the workflow sleeps until the window closes and runs one final
  pass, the 24th batch, which is always kept for it, so those uploads are scored
  then instead of waiting for the hourly sweep.
- The hourly `0 * * * *` trigger posts an empty body: the App wakes the workflow
  for up to 25 flagged organizations that have a photo that can progress now
  (not claimed, and either small or with a model and budget left), oldest first.
  Organizations that are stuck never take a slot. When jobs-cron cannot be
  reached the App scores one organization itself.

See [Scheduled jobs](./scheduled-jobs.md#photo-quality).

### Model and mock

The analyzer is an adapter in `photo-quality.server.ts`: Gemini through
`generateStructured` in `@repo/ai/server` (image bytes, never a URL), and the
answer is parsed again strictly. `PHOTO_QUALITY_MOCK=true` or `MOCKS=true`
answers from a deterministic emulator, only when `BASE_URL` is local.

### Privacy

While `media.photo_quality` is on for an organization and
`GOOGLE_GENERATIVE_AI_API_KEY` is set, the bytes of every photo a person put in
its library (sources `library` and `ai-studio`) are sent to Google's Gemini API
for scoring. That can include photos of people or documents an organization
uploads. Only the image and a fixed prompt go out: no file name, caption,
organization or user data. List Google as a sub-processor before enabling the
flag in production, and tell the organization before turning it on for them.
Small photos are judged from their stored size and never sent.

### Rollout

1. Apply the migration (`npm run db:migrate:deploy`,
   `npm run db:migrate:d1:local -w app` locally; D1 in production).
2. Deploy the App, then jobs-cron (new `PHOTO_QUALITY_WORKFLOW` binding).
3. Turn on `media.photo_quality` for an organization in Admin. Existing photos
   are backfilled at up to 200 a day.
