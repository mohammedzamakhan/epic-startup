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
  `photo-quality`). At the limit the job answers `limited: true` and the hourly
  sweep resumes later.
- Without `GOOGLE_GENERATIVE_AI_API_KEY` only small photos are flagged; bigger
  ones stay waiting, so adding a key later scores them.
- Replacing or editing an image resets its score.
- Media shows a score badge on each card, a **Needs a better photo** filter
  (`?quality=weak`: under 50, or too small), and the score and issues in photo
  details. **Fix in photo studio** opens the studio on that photo with the
  issues as chips and the studio's "Extra direction" filled in. The same works
  as a link: `/:org/media?studio=<assetId>&issues=too_dark,blurry`.

### Background job

Uploads and replaces wake `PhotoQualityWorkflow` in jobs-cron
(`POST /workflows/photo-quality/start` with `{ organizationId }`), which calls
`POST /resources/jobs/photo-quality` (internal token) in batches of 10, 20
seconds apart, at most 24 batches. Each batch claims its photos
(`qualityClaimedAt`, ten-minute lease), so two instances never pay the model for
the same photo; a score is written only while the claim is still the batch's own
and the file is the one it read, so a replace in between starts over. The hourly
`0 * * * *` trigger posts an empty body: the App wakes the workflow for up to 25
flagged organizations with photos waiting, oldest first, or runs one batch
itself when jobs-cron cannot be reached. See
[Scheduled jobs](./scheduled-jobs.md#photo-quality).

### Model and mock

The analyzer is an adapter in `photo-quality.server.ts`: Gemini through
`generateObject` in `@repo/ai/server` (image bytes, never a URL), and the answer
is parsed again strictly. `PHOTO_QUALITY_MOCK=true` or `MOCKS=true` answers from
a deterministic emulator, only when `BASE_URL` is local.

### Rollout

1. Apply the migration (`npm run db:migrate:deploy`,
   `npm run db:migrate:d1:local -w app` locally; D1 in production).
2. Deploy the App, then jobs-cron (new `PHOTO_QUALITY_WORKFLOW` binding).
3. Turn on `media.photo_quality` for an organization in Admin. Existing photos
   are backfilled at up to 200 a day.
