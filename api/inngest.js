// api/inngest.js — tiered stories + Nano Banana Pro (Gemini) illustrations
const { serve } = require("inngest/node");
const { Inngest } = require("inngest");
const https = require("https");
const crypto = require("crypto");
const { Resend } = require("resend");
const { put, del } = require("@vercel/blob");
const { PDFDocument } = require("pdf-lib");
const { createLuluPrintJob, buildCoverPdf } = require("./lulu");
const { sendAlertEmail } = require("./alert-lib");

// Same derivation as api/approve-print.js — the two must agree for the "Approve &
// Send" link in the review email to actually validate.
function adminToken(storyId) {
  return crypto
    .createHmac("sha256", process.env.ADMIN_WEBHOOK_SECRET || "dev-secret")
    .update(storyId)
    .digest("hex")
    .slice(0, 24);
}

const inngest = new Inngest({
  id: "growingminds",
  eventKey: process.env.INNGEST_EVENT_KEY
});

// How long story-related Redis keys (outline, chapters, character reference,
// illustrations) survive. A customer who buys the $2.99 preview can realistically
// take weeks or months to decide on the full $35 book — a shorter TTL here meant
// the cache could vanish before they came back, causing the full order to silently
// regenerate everything from scratch (different outline, different chapters 1-3)
// rather than continuing what they already read and paid for.
const STORY_DATA_TTL = 60 * 60 * 24 * 180; // 180 days

// Case-insensitive, whitespace-tolerant — a strict === "true" check against a
// human-typed Vercel env var silently fell back to real-time generation when
// this was set to "True" instead of "true", with nothing in the logs to
// explain why. Confirmed live: this exact typo was the actual cause of a real
// test order running real-time instead of batch.
function isBatchIllustrationsEnabled() {
  return (process.env.USE_BATCH_ILLUSTRATIONS || "").trim().toLowerCase() === "true";
}

// ── STORY TIERS BY AGE ──
// imagesPerChap = distinct illustrated moments per interior chapter. Chapter 0
// (the first chapter) gets the same imagesPerChap budget as every other
// chapter — key "0-0" doubles as the full-bleed cover, and any remaining keys
// ("0-1", "0-2", ...) become chapter 1's own interior images instead of being
// left with none (see the chapter-0 handling in generatePDF).
//
// age<=5's chapCount was cut from 30 to 21 (2026-11-24) after real editorial
// feedback on a test book: 30 chapters at this tier's word count repeated the
// same emotional-processing beat too many times and read as predictable
// rather than suspenseful. Scoped to this tier only — age<=9's realized
// length already lands close to comparable real chapter books, and age>9 is
// already short relative to typical middle-grade novels, so cutting its
// chapter count would pull it further from genre norms, not closer.
//
// Image-cost math (TEMPORARY EXPERIMENT, 2026-11-10, two real test orders,
// cost accepted deliberately — bumped from the original flat 5/10/15 total
// images to 1/chapter (age>9), 2/chapter (age<=9), 3/chapter (age<=5)), now
// current for all three tiers: age>9 1+29 images (30 chapters × 1) ~$4.13
// real-time / ~$2.18 batch; age<=9 2+58 images (30 chapters × 2) ~$8.15 /
// ~$4.19; age<=5 1+62 images (21 chapters × 3) ~$8.55 / ~$4.39 — cover
// $0.24 real-time, interior $0.134 real-time or ~$0.067 batch — before Lulu
// print ($9.57-$22.83), Claude text, and Resend/Blob/Vercel overhead.
// Revisit against $35/$50 pricing before this becomes the real default.
// Known risk: a single batch job this size is much bigger than the ~2-image
// job this pipeline was originally validated against — the existing
// real-time fallback for anything batch doesn't deliver (see
// submit-illustration-batch below) covers a partial loss, just at higher
// per-image cost for whatever falls back.
function getStoryTier(age) {
  const a = parseInt(age);
  if (a <= 5) return { chapCount: 21, minWords: 200, maxWords: 400, maxTokensPerChap: 800,  imagesPerChap: 3, label: "illustrated novel" };
  if (a <= 9) return { chapCount: 30, minWords: 300, maxWords: 600, maxTokensPerChap: 1200, imagesPerChap: 2, label: "illustrated chapter book" };
  return       { chapCount: 30, minWords: 400, maxWords: 800, maxTokensPerChap: 1600, imagesPerChap: 1, label: "novel" };
}

// Each outline chapter now carries an array of distinct imagePrompts (one per
// illustrated moment in that chapter, see generateOutline) rather than a
// single string. subIndex selects which one; falls back gracefully to index 0
// or the old singular `imagePrompt` field for any outline still cached in
// Redis from before this schema existed (STORY_DATA_TTL keeps outlines around
// up to 180 days, so an in-flight preview-to-full-order upgrade can hit this).
function getChapterImagePrompt(chap, subIndex, fallbackPrompt) {
  if (!chap) return fallbackPrompt;
  if (Array.isArray(chap.imagePrompts) && chap.imagePrompts.length > 0) {
    return chap.imagePrompts[subIndex] || chap.imagePrompts[0];
  }
  if (chap.imagePrompt) return chap.imagePrompt;
  return fallbackPrompt;
}

// Parallel to getChapterImagePrompt, same subIndex — a short, factual
// location/time-of-day/weather phrase the outline is asked to keep
// IDENTICAL (copied verbatim) across images that depict one continuous
// scene, so the setting can't silently drift the way free prose in
// imagePrompts alone kept drifting (confirmed on a real order: two images
// of the same moment showed a snowy field, then a flowery summer meadow).
// Returns '' for any outline cached before this field existed, so older
// in-flight orders just fall back to no explicit setting line rather than
// erroring.
function getChapterImageSetting(chap, subIndex) {
  if (!chap || !Array.isArray(chap.imageSettings) || chap.imageSettings.length === 0) return '';
  return chap.imageSettings[subIndex] || chap.imageSettings[0] || '';
}

// Chapter-by-chapter imageSettings (above) only guarantees consistency WITHIN
// one continuous scene — nothing pinned the book's overall season/weather
// across the whole story, so each chapter's imageSettings was generated in
// isolation and could drift between outdoor scenes (confirmed on a real
// order: chapters clearly establishing cold autumn mornings and frost still
// produced some outdoor images with lush green summer meadows and flowers).
// outline[0].season is a one-time, book-wide season decision made at outline
// time (see generateOutline); this appends it as a hard override so it wins
// even when a chapter's own imageSettings phrase doesn't mention weather at
// all. Returns '' for any outline cached before this field existed.
function getBookSeasonLine(outline) {
  const season = outline?.[0]?.season;
  if (!season) return '';
  return ` BOOK-WIDE SEASON RULE: regardless of anything else in this description, this entire book's established season is ${season} — every outdoor image (foliage, ground cover, sky, light quality, any flowers or plants) must match this exactly. Never shift to a different season's markers (no lush green summer grass, no spring blossoms, no snow) anywhere in the book unless the setting above explicitly says so.`;
}

// Every scene prompt tells Gemini to "keep hair, eyes, face, and outfit
// identical" to the main character's one reference image — necessary so the
// character's look doesn't drift across 60+ separate calls (same reasoning
// as the season/hair-length fixes above), but it's a blanket rule with no
// exception, so it also forces the reference sheet's default daytime outfit
// into bed/sleep scenes where the text calls for pajamas instead (confirmed:
// bedroom/waking-up scenes rendered in the same daytime outfit as every
// other scene). Detects a bed/sleep moment from its own imagePrompt/
// imageSetting text and overrides the "keep outfit identical" instruction
// for that one image only — everything else (hair, eyes, face) still must
// match the reference.
const BED_SCENE_RE = /\bbed(room)?\b|\bpajamas?\b|\bpyjamas?\b|\btucked in\b|\bwaking up\b|\bwakes up\b|\basleep\b|\bbedtime\b|\bnightgown\b|\bunder the covers\b|\bnightlight\b/i;
function getBedSceneClothingOverride(promptText, imageSetting) {
  const text = `${promptText || ''} ${imageSetting || ''}`;
  if (!BED_SCENE_RE.test(text)) return '';
  return ` CLOTHING OVERRIDE: this is a bed/sleep moment — draw the main character in pajamas or simple sleepwear instead of the outfit shown in the reference image. Keep their hair, eyes, and face identical to the reference; only the clothing changes for this one scene.`;
}

// The intake form's raw hairLength values ("crew cut", "to the shoulders",
// etc.) fed straight into a prompt as "to the shoulders, straight, blonde
// hair" read awkwardly — the length modifier sits three words away from
// "hair" instead of right next to it. Confirmed on a real generation: a boy
// with hairLength "to the shoulders" came out with short hair anyway, which
// also fits image models' well-known tendency to skew shoulder-length/long
// hair female regardless of the character's stated gender. Mapping to a
// cleaner descriptor AND reordering so length sits immediately before "hair"
// (strongest position) is the fix for the phrasing half of this; see
// buildCharDesc below for the explicit anti-bias instruction, the other half.
const HAIR_LENGTH_DESCRIPTORS = {
  "crew cut": "very short, buzzed",
  "regular cut": "short",
  "past the ears": "medium-length, just past the ears",
  "to the shoulders": "shoulder-length",
  "long": "long, past the shoulders",
};

function buildHairDescriptor(hair, hairLength, hairStyle) {
  const lengthDesc = HAIR_LENGTH_DESCRIPTORS[(hairLength || "").toLowerCase()] || hairLength;
  return [hair, hairStyle, lengthDesc].filter(Boolean).join(", ").toLowerCase();
}

// Shared character description for image-generation prompts specifically
// (not the text-only "Hero:" line in generateOutline/generateChapterBatch,
// where an LLM writing prose has no equivalent gender-bias-in-hair-length
// failure mode). The explicit anti-bias sentence is the other half of the
// hair-length fix above.
function buildCharDesc(ethnicity, hair, hairLength, hairStyle, eye, age) {
  const ethnicityDesc = ethnicity ? `${ethnicity} ` : "";
  const hairDesc = buildHairDescriptor(hair, hairLength, hairStyle);
  const lengthDesc = HAIR_LENGTH_DESCRIPTORS[(hairLength || "").toLowerCase()] || hairLength;
  const lengthRule = lengthDesc
    ? ` CRITICAL HAIR LENGTH RULE: the hair must be ${lengthDesc} in this exact image — regardless of the character's gender, and regardless of pose. Even in a running, jumping, reaching, or other active/dynamic pose, do not shorten, simplify, or tie back the hair for the sake of the pose; keep it the same length as stated here in every single illustration.`
    : "";
  // Stating the real age here (not just "a young child") gives every scene
  // prompt a concrete, repeated anchor for how old/small the character
  // should look — confirmed necessary on a real order: with only "a young
  // child" to go on, the main character's own body proportions drifted
  // noticeably older specifically in busier, multi-reference-image scenes
  // (several other people in frame at once), even though her own reference
  // image alone kept her looking right in quieter solo shots.
  const ageDesc = age ? `${age}-year-old ` : "young ";
  return `a ${ageDesc}${ethnicityDesc}child with ${hairDesc} hair and ${eye} eyes.${lengthRule}`;
}

// ── MAIN INNGEST FUNCTION ──
const generateStoryOrder = inngest.createFunction(
  {
    id: "generate-story-order",
    retries: 2,
    // This bounds step EXECUTION time, not total wall-clock duration — it does
    // NOT cap how long step.sleep/step.waitForEvent can durably wait within a
    // single run. Proven by the 7-day admin-approval wait below, and relied on
    // again by the illustration batch-mode poll loop (up to ~19h of step.sleep
    // across its backoff schedule) — neither would work if this were a hard
    // wall-clock ceiling on the whole run.
    timeout: "60m",
    // Catch-all safety net: fires once a run exhausts its retries and fails for good,
    // no matter which step or line caused it — so a failure mode nobody specifically
    // wrote an alert for still gets one, instead of only showing up in Vercel logs.
    onFailure: async ({ event, error }) => {
      const orig = event.data.event?.data || {};
      await sendAlertEmail(
        `Full order FAILED — ${orig.childName || 'unknown'} (${orig.storyId || 'unknown'})`,
        `generate-story-order failed permanently after exhausting retries.\n\nstoryId: ${orig.storyId}\nchildName: ${orig.childName}\ncustomerEmail: ${orig.customerEmail}\n\nError: ${error?.name}: ${error?.message}`
      );
    }
  },
  { event: "order/completed" },
  async ({ event, step }) => {
    const { storyToken, childName, storyId, customerEmail, customDetails, printQuality, shippingAddress } = event.data;
    const childData = decodeStoryData(storyToken);
    if (!childData) throw new Error("Could not decode story token");
    // Merge customDetails from event (not stored in token to keep it short)
    if (customDetails) childData.customDetails = customDetails;

    const tier = getStoryTier(childData.age);
    console.log(`Starting ${tier.label} for ${childName} (${tier.chapCount} chapters)`);

    // Stored for the eventual Lulu print submission to pick the right
    // POD_PACKAGE_ID (standard vs premium color) — that pipeline isn't wired
    // into the live flow yet, so this just sits here until it is. 30-day TTL,
    // matching the other storyId-keyed Redis records for this order.
    await step.run("save-print-quality", async () => {
      await redisRequest("SET", [`printquality:${storyId}`, printQuality || "standard", "EX", 2592000]);
    });

    // Step 1: Generate chapter outline — save to Redis immediately
    const outline = await step.run("generate-outline", async () => {
      // Use cached outline from generate-preview if available (same story as $2.99 preview)
      const cached = await redisRequest("GET", [`outline:${storyId}`]);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          if (Array.isArray(parsed) && parsed.length > 0) {
            console.log(`Using cached outline for ${storyId} (${parsed.length} chapters)`);
            return parsed;
          }
        } catch(e) {}
      }
      const result = await generateOutline(childData, tier);
      await redisRequest("SET", [`outline:${storyId}`, JSON.stringify(result), "EX", STORY_DATA_TTL]);
      console.log(`Saved outline with ${result.length} chapters to Redis`);
      return result;
    });

    // The preview already wrote and emailed chapters 1-3 (or however many) to the
    // customer — reuse that exact text instead of asking Claude to write it again
    // from scratch, which produces different prose even from the same outline.
    // Memoized in its own step so a retry mid-run can't shift these boundaries.
    const startChapter = await step.run("check-existing-chapters", async () => {
      const existing = await getChaptersFromRedis(storyId);
      if (existing.length > 0) {
        console.log(`Reusing ${existing.length} chapters already written for ${storyId}`);
      }
      return existing.length;
    });

    // Step 2: Generate remaining chapters in batches — save each batch to Airtable
    // immediately. This means chapter text never lives in Inngest state.
    const BATCH_SIZE = 4;
    const batches = Math.ceil(Math.max(0, outline.length - startChapter) / BATCH_SIZE);

    for (let b = 0; b < batches; b++) {
      await step.run(`generate-batch-${b + 1}`, async () => {
        const start = startChapter + b * BATCH_SIZE;
        const end = Math.min(start + BATCH_SIZE, outline.length);
        console.log(`Generating batch ${b + 1}/${batches}: chapters ${start + 1}–${end}`);

        // Retrieve prior chapters from Redis for context
        const priorChapters = await getChaptersFromRedis(storyId);

        // Generate this batch
        const batchChapters = await generateChapterBatch(childData, outline, start, end, priorChapters, tier);

        // Save to Redis immediately
        await saveChaptersToRedis(storyId, priorChapters, batchChapters);

        return { saved: batchChapters.length };
      });
    }

    // Step 3: Generate illustrations in batches of 10
    let illustrations = {};
    console.log(`ILLUSTRATIONS CHECK: GEMINI_API_KEY=${!!process.env.GEMINI_API_KEY}, SKIP_ILLUSTRATIONS=${process.env.SKIP_ILLUSTRATIONS}, USE_BATCH_ILLUSTRATIONS=${JSON.stringify(process.env.USE_BATCH_ILLUSTRATIONS)} (batch mode ${isBatchIllustrationsEnabled() ? "ON" : "OFF"})`);
    if (process.env.GEMINI_API_KEY && process.env.SKIP_ILLUSTRATIONS !== "true") {
      const IMG_BATCH = 10;
      // Retrieve outline fresh from Redis — Inngest state may be empty on replay
      const freshOutlineData = await redisRequest("GET", [`outline:${storyId}`]);
      const freshOutline = freshOutlineData ? JSON.parse(freshOutlineData) : outline;
      console.log(`Fresh outline length: ${freshOutline.length}`);
      // Every chapter, including chapter 0, gets tier.imagesPerChap distinct
      // images, keyed "{chapterIndex}-{subIndex}" — chapter 0's own outline
      // entry already carries a full set of distinct imagePrompts same as
      // any other chapter. Key "0-0" specifically doubles as the full-bleed
      // cover (see isCover checks below and in buildIllustrationPromptContext);
      // generatePDF skips that one specific key for chapter 1's interior
      // images so the cover scene isn't repeated inline, but still uses
      // "0-1", "0-2", etc. as chapter 1's own distinct interior illustrations
      // instead of leaving it with none.
      const imagesPerChap = tier.imagesPerChap || 1;
      const allImageKeys = [];
      for (let ci = 0; ci < freshOutline.length; ci++) {
        for (let sub = 0; sub < imagesPerChap; sub++) {
          allImageKeys.push(`${ci}-${sub}`);
        }
      }
      console.log(`IMAGE KEYS: outline.length=${freshOutline.length}, imagesPerChap=${imagesPerChap}, keys=${allImageKeys.length}`);

      if (isBatchIllustrationsEnabled()) {
        // ── Batch path: cover stays real-time (needs to feel instant on the free
        // preview), every interior image routes through Gemini's batch endpoint —
        // confirmed ~half the per-image cost, at the price of taking longer
        // (confirmed via a real completed test job: ~1.5 minutes for 2 images,
        // nowhere near Gemini's 24h worst-case SLA). Safe to let this take a
        // while regardless: the order already waits on a human "Approve & Send"
        // click (up to 7 days) and Lulu print+ship (days) before the customer
        // sees the book, so illustration turnaround doesn't change when the
        // book actually arrives.
        const interiorKeys = allImageKeys.filter((k) => k !== '0-0');

        const coverResult = await step.run("generate-cover", async () => {
          const promptCtx = buildIllustrationPromptContext(childData, freshOutline, tier);
          const existingUrls = await getIllustrationsFromRedis(storyId);
          const referenceBytes = await getOrCreateCharacterReference(storyId, promptCtx.referencePrompt, promptCtx.fallbackReferencePrompt);
          const companionBytes = await getOrCreateCompanionReference(storyId, childData.friend);
          const inventedCompanionBytes = await getOrCreateCompanionReference(storyId, freshOutline[0]?.inventedCreatureCompanion, 'inventedCreature', referenceBytes);
          const namedPeopleRefs = (await Promise.all(
            parseIllustrationPeople(childData.customDetails).map(async (p) => ({
              name: p.name,
              bytes: await getOrCreateCompanionReference(storyId, p.description, 'person', referenceBytes, p.name),
            }))
          )).filter((p) => p.bytes);
          let coverUrl = existingUrls['0-0'];
          if (coverUrl) {
            console.log(`Cover reused from preview: ${coverUrl.slice(0, 60)}`);
          } else {
            const { scenePrompt, fallbackScenePrompt, promptText, imageSetting, isRecurringSetting } = promptCtx.buildScene('0-0');
            const coverImageConfig = { aspectRatio: "3:4", imageSize: "4K" };
            const roomBytes = isRecurringSetting ? await getOrCreateRoomReference(storyId, imageSetting) : null;
            const gen = await callGeminiImageWithSafeRetry(referenceBytes, scenePrompt, fallbackScenePrompt, coverImageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
            const peopleInScene = detectPeopleInScene(promptText, namedPeopleRefs);
            const regenerate = async (issues) => {
              const correctedScene = `${scenePrompt}\n\nIMPORTANT CORRECTION — a previous attempt at this exact scene got this wrong: ${issues} Make sure every character's apparent age and size relative to each other matches their reference images exactly.`;
              const retryGen = await callGeminiImageWithSafeRetry(referenceBytes, correctedScene, fallbackScenePrompt, coverImageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
              return retryGen.bytes;
            };
            const verifiedBytes = await verifyAndRetry(gen.bytes, regenerate, referenceBytes, peopleInScene, storyId, '0-0');
            const blob = await put(`illustrations/${storyId}/0-0.png`, verifiedBytes, { access: 'public', contentType: 'image/png' });
            coverUrl = blob.url;
            await saveIllustrationsToRedis(storyId, { '0-0': coverUrl });
            console.log(`Cover generated (4K, real-time)`);
            await logImageCost(storyId, "cover4K");
          }
          // Every reference used above is already persisted to Blob with its
          // URL cached in Redis (see loadAllReferenceBytes) — returning only
          // the cover URL keeps this step's output small. Downstream steps
          // that need the actual reference bytes re-fetch them from that
          // cache instead of threading base64 through step state.
          return { coverUrl };
        });
        illustrations['0-0'] = coverResult.coverUrl;

        if (interiorKeys.length > 0) {
          // Cap each batch job's image count so a single outbound submission
          // can never get big enough to OOM the function or stall long enough
          // to be killed by a proxy. Confirmed on a real order: one ~58-image
          // job's terminal response (every image's base64 data, duplicated
          // across two JSON paths per extractBatchResults' comment) crashed
          // Vercel's Hobby plan's fixed 1024MB limit outright ("instance was
          // killed because it ran out of available memory") — and Hobby has
          // no higher tier to move to. A 2-image test job has always worked
          // fine with 3 reference images (main character + companion +
          // invented companion) embedded per item, so 3 refs × 20 images ≈ 60
          // duplicated reference blobs per request is the proven-safe budget.
          // Named-person references (parseIllustrationPeople) can add several
          // more reference images per item on top of that — confirmed on a
          // real order: a story with 5 named people (8 reference images per
          // item) crashed submit-illustration-batch outright with an
          // unhandled 500 before any step output, since the same fixed chunk
          // size of 20 now embedded ~160 duplicated reference blobs in one
          // request. Scale the chunk size down to hold that same ~60-blob
          // budget regardless of how many named people a story has, so a
          // bigger cast means smaller (not fewer) batch jobs rather than a
          // bigger request. All chunks are submitted up front and polled
          // together below so total wait time is bounded by the slowest
          // single chunk, not the sum of all of them.
          const referenceImageCount = 1 // main character — always present
            + (childData.friend && childData.friend !== 'none' ? 1 : 0)
            + (freshOutline[0]?.inventedCreatureCompanion ? 1 : 0)
            + parseIllustrationPeople(childData.customDetails).length;
          const MAX_IMAGES_PER_BATCH_JOB = Math.max(1, Math.floor(60 / referenceImageCount));
          const chunks = [];
          for (let i = 0; i < interiorKeys.length; i += MAX_IMAGES_PER_BATCH_JOB) {
            chunks.push(interiorKeys.slice(i, i + MAX_IMAGES_PER_BATCH_JOB));
          }

          const batchJobNames = await step.run("submit-illustration-batch", async () => {
            const promptCtx = buildIllustrationPromptContext(childData, freshOutline, tier);
            const { referenceBytes, companionBytes, inventedCompanionBytes, namedPeopleRefs } = await loadAllReferenceBytes(storyId, childData, freshOutline, promptCtx);
            const jobNames = [];
            for (const chunk of chunks) {
              // Sequential, not Promise.all — so two keys sharing a brand-new
              // recurring setting don't both miss getOrCreateRoomReference's
              // Redis cache at once and each generate their own (redundant,
              // not incorrect, but wasted) room reference.
              const items = [];
              for (const key of chunk) {
                const { scenePrompt, imageSetting, isRecurringSetting } = promptCtx.buildScene(key);
                const roomBytes = isRecurringSetting ? await getOrCreateRoomReference(storyId, imageSetting) : null;
                items.push({
                  key,
                  parts: buildCharacterParts(referenceBytes, scenePrompt, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes),
                  imageConfig: { aspectRatio: "4:3", imageSize: "2K" },
                });
              }
              const jobName = await submitBatchImageJob(items);
              console.log(`Submitted illustration batch job ${jobName} for ${chunk.length} images`);
              await logImageCost(storyId, "interiorBatch2K", chunk.length);
              jobNames.push(jobName);
            }
            return jobNames;
          });

          // Bounded poll with increasing backoff, same schedule as before —
          // now checks every still-pending chunk each round instead of just
          // one job, and stops once every chunk has reached a terminal
          // state. Extraction and Blob upload still happen INSIDE this
          // step.run once a chunk's terminal state is seen, so the (large,
          // base64-image-laden) raw job response never has to be returned as
          // step output and bloat Inngest's memoized state.
          const POLL_SCHEDULE = ["1m", "2m", "5m", "10m", "15m", "30m", "30m", "1h", "1h", "2h", "2h", "4h", "4h", "4h"];
          const terminalChunks = new Set();
          for (let i = 0; i < POLL_SCHEDULE.length; i++) {
            if (terminalChunks.size === batchJobNames.length) break;
            await step.sleep(`batch-poll-wait-${i}`, POLL_SCHEDULE[i]);
            const pollResults = await step.run(`batch-poll-check-${i}`, async () => {
              // Loaded once per poll round (cheap cache hits — see
              // loadAllReferenceBytes), not per chunk/key, since neither
              // varies across this round's images. Used below to verify each
              // newly-saved image's age/size against its references before
              // accepting it — see verifyAndRetry.
              const promptCtx = buildIllustrationPromptContext(childData, freshOutline, tier);
              const { referenceBytes, companionBytes, inventedCompanionBytes, namedPeopleRefs } = await loadAllReferenceBytes(storyId, childData, freshOutline, promptCtx);
              const out = [];
              for (let idx = 0; idx < batchJobNames.length; idx++) {
                if (terminalChunks.has(idx)) continue;
                const jobName = batchJobNames[idx];
                const chunkKeys = chunks[idx];
                // A single failed status check (network blip, a response big
                // enough to still time out even at 120s) shouldn't kill the
                // whole order — treat it the same as "not terminal yet" and
                // let the next scheduled poll try again, rather than letting
                // it throw and, after retries exhaust, fail the entire run.
                let job;
                try {
                  job = await checkBatchJob(jobName);
                } catch (e) {
                  console.error(`Batch poll ${i + 1} check failed for chunk ${idx} (${jobName}), will retry next scheduled poll: ${e.message}`);
                  out.push({ idx, terminal: false, state: "CHECK_FAILED" });
                  continue;
                }
                const state = job?.metadata?.state || "";
                const terminal = /SUCCEED|FAIL|CANCEL|EXPIR/i.test(state);
                if (!terminal) {
                  out.push({ idx, terminal: false, state });
                  continue;
                }
                const saved = [];
                if (/SUCCEED/i.test(state)) {
                  const results = extractBatchResults(job);
                  const toSave = {};
                  for (const key of chunkKeys) {
                    const r = results.get(key);
                    if (r?.bytes) {
                      const { scenePrompt, fallbackScenePrompt, promptText, imageSetting, isRecurringSetting } = promptCtx.buildScene(key);
                      const batchImageConfig = { aspectRatio: "4:3", imageSize: "2K" };
                      const peopleInScene = detectPeopleInScene(promptText, namedPeopleRefs);
                      const regenerate = async (issues) => {
                        // Already created (cache hit) during submit-illustration-batch
                        // for this same key if its setting recurs — this just
                        // re-fetches it for the retry.
                        const roomBytes = isRecurringSetting ? await getOrCreateRoomReference(storyId, imageSetting) : null;
                        const correctedScene = `${scenePrompt}\n\nIMPORTANT CORRECTION — a previous attempt at this exact scene got this wrong: ${issues} Make sure every character's apparent age and size relative to each other matches their reference images exactly.`;
                        const retryGen = await callGeminiImageWithSafeRetry(referenceBytes, correctedScene, fallbackScenePrompt, batchImageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
                        return retryGen.bytes;
                      };
                      const verifiedBytes = await verifyAndRetry(r.bytes, regenerate, referenceBytes, peopleInScene, storyId, key);
                      const blob = await put(`illustrations/${storyId}/${key}.png`, verifiedBytes, { access: 'public', contentType: 'image/png' });
                      toSave[key] = blob.url;
                      saved.push(key);
                    }
                  }
                  if (saved.length) await saveIllustrationsToRedis(storyId, toSave);
                } else {
                  console.error(`Illustration batch job ${jobName} (chunk ${idx}) ended in state ${state}`);
                }
                out.push({ idx, terminal: true, state, saved });
              }
              return out;
            });
            for (const r of pollResults) {
              if (r.terminal) {
                terminalChunks.add(r.idx);
                console.log(`Batch poll ${i + 1}: chunk ${r.idx} reached terminal state ${r.state}, saved ${r.saved.length}/${chunks[r.idx].length}`);
              } else {
                console.log(`Batch poll ${i + 1}: chunk ${r.idx} state=${r.state}`);
              }
            }
          }
          if (terminalChunks.size < batchJobNames.length) {
            console.error(`${batchJobNames.length - terminalChunks.size}/${batchJobNames.length} illustration batch chunks still not done after full poll schedule — falling back to real-time for anything missing`);
          }

          // Cheap re-read (URLs only, not image bytes) to see what batch actually saved.
          const savedFromBatch = await getIllustrationsFromRedis(storyId);
          for (const key of interiorKeys) {
            if (savedFromBatch[key]) illustrations[key] = savedFromBatch[key];
          }

          // Real-time fallback for anything batch didn't deliver — a job that
          // errored, timed out, or had an individual image missing/rejected.
          const stillMissing = interiorKeys.filter((k) => !illustrations[k]);
          if (stillMissing.length > 0) {
            const fallback = await step.run("generate-illustrations-fallback", async () => {
              const promptCtx = buildIllustrationPromptContext(childData, freshOutline, tier);
              const { referenceBytes, companionBytes, inventedCompanionBytes, namedPeopleRefs } = await loadAllReferenceBytes(storyId, childData, freshOutline, promptCtx);
              const result = {};
              const failures = [];
              for (const key of stillMissing) {
                try {
                  const { scenePrompt, fallbackScenePrompt, promptText, imageSetting, isRecurringSetting } = promptCtx.buildScene(key);
                  const fallbackImageConfig = { aspectRatio: "4:3", imageSize: "2K" };
                  const roomBytes = isRecurringSetting ? await getOrCreateRoomReference(storyId, imageSetting) : null;
                  const gen = await callGeminiImageWithSafeRetry(referenceBytes, scenePrompt, fallbackScenePrompt, fallbackImageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
                  const peopleInScene = detectPeopleInScene(promptText, namedPeopleRefs);
                  const regenerate = async (issues) => {
                    const correctedScene = `${scenePrompt}\n\nIMPORTANT CORRECTION — a previous attempt at this exact scene got this wrong: ${issues} Make sure every character's apparent age and size relative to each other matches their reference images exactly.`;
                    const retryGen = await callGeminiImageWithSafeRetry(referenceBytes, correctedScene, fallbackScenePrompt, fallbackImageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
                    return retryGen.bytes;
                  };
                  const verifiedBytes = await verifyAndRetry(gen.bytes, regenerate, referenceBytes, peopleInScene, storyId, key);
                  const blob = await put(`illustrations/${storyId}/${key}.png`, verifiedBytes, { access: 'public', contentType: 'image/png' });
                  result[key] = blob.url;
                  console.log(`Image ${key} generated via real-time fallback (2K)`);
                  await logImageCost(storyId, "interiorRealtime2K");
                } catch (err) {
                  console.error(`Image ${key} failed (batch + fallback both failed): ${err.message}`);
                  failures.push({ key, error: err.message });
                }
              }
              if (Object.keys(result).length) await saveIllustrationsToRedis(storyId, result);
              return { saved: result, failed: failures };
            });
            Object.assign(illustrations, fallback.saved);
            if (fallback.failed.length > 0) {
              await sendAlertEmail(
                `Illustration failures — ${childName}'s book (${storyId})`,
                `Batch mode: ${fallback.failed.length}/${stillMissing.length} images failed after both batch and real-time fallback.\n\n` +
                fallback.failed.map((f) => `${f.key}: ${f.error}`).join('\n')
              );
            }
          }
        }

      } else {

      const imgBatches = Math.ceil(allImageKeys.length / IMG_BATCH);
      console.log(`STARTING ${imgBatches} illustration batches`);

      for (let b = 0; b < imgBatches; b++) {
        await step.run(`generate-illustrations-${b + 1}`, async () => {
          const start = b * IMG_BATCH;
          const keys = allImageKeys.slice(start, start + IMG_BATCH);
          console.log(`Generating illustration batch ${b + 1}/${imgBatches}: ${keys.length} images`);

          const { name, age, ethnicity, hair, hairLength, hairStyle, eye, city, region, genre, genreStyle, friend, customDetails } = childData;
          const charDesc = buildCharDesc(ethnicity, hair, hairLength, hairStyle, eye, age);

          // Only the primary character (and any secondary character with an explicit
          // physical description) gets drawn as a specific, identifiable individual —
          // other named people in the story (friends, siblings, classmates) may be real
          // people, so they must never get an invented likeness.
          const illustrationDetails = extractIllustrationDetails(customDetails);
          const characterPolicy = `\n\nIMPORTANT — depicting people: Only ${name} should be drawn as a specific, identifiable individual with a consistent face and appearance. Any other named real person — parents, siblings, friends, classmates, a teacher, etc. — must be left OUT of the illustration entirely unless a physical description for them is explicitly given below. This overrides the scene description above: if that scene mentions, implies, or is about another person (friends celebrating with ${name}, a teacher listening to ${name}, classmates nearby, a group, etc.) and no physical description for them is given below, do NOT draw that person at all — not as a named figure, not as a generic faceless or turned-away figure, not as a blurred or out-of-focus shape in the background. Re-frame the shot to show only ${name} — their own action, reaction, or expression — and the setting, as if everyone else had been cropped out of frame, since any invented depiction risks looking nothing like the real person.${illustrationDetails ? `\n\nPhysical descriptions to match exactly for these people if they appear in the scene:\n${illustrationDetails}` : ''}`;
          // Pets are the opposite case from real people above — they're meant to be
          // drawn, but only as whatever species/appearance was actually established
          // for them, never invented from scratch (this is what put a golden retriever
          // into a story whose only companion animal is a cat).
          const inventedCreatureDesc = freshOutline[0]?.inventedCreatureCompanion;
          const companionPolicy = (friend && friend !== 'none'
            ? `\n\nCOMPANION RULE: ${name}'s established companion(s) — ${friend} — must be drawn to match exactly what's already established (species, breed, coloring, etc.) whenever they appear in a scene. Never substitute a different kind of animal or a different person than what's specified — for example, never draw a dog if the companion is a cat.`
            : '') + (inventedCreatureDesc
            ? `\n\nINVENTED CREATURE RULE: This story also has a separate magical creature invented for this story (not ${name}'s established companion, if any) — ${inventedCreatureDesc} — which must be drawn to match exactly this description (species/type, size, coloring, markings) every time it appears, never redesigned or substituted for a different creature.`
            : '');

          // Genre-specific illustration style
          const genreVisual = {
            'Magic & Wizards': 'cozy cottage magic, glowing spell effects, warm candlelight',
            'Enchanted Forest': 'lush woodland, soft dappled light, fairy tale flora',
            'Friendly Dragons': 'bright colorful dragon, friendly fantasy world',
            'Animal Kingdom': 'beatrix potter style, cozy anthropomorphic animals',
            'Cozy Magic': 'studio ghibli inspired, warm town setting, everyday magic',
            'Unicorns & Magic': 'rainbow meadows, sparkle and shimmer, magical creatures',
            'Wizard Academy': 'magical boarding school, gothic architecture, warm torch light',
            'Dragon Rider': 'epic mountain vistas, dragon in flight, sweeping skies',
            'Enchanted Quest': 'classic fantasy landscape, portal worlds, magical kingdoms',
            'Superhero Origin': 'dynamic comic book style, action poses, bright colors',
            'Mystery & Magic': 'atmospheric fog, mysterious glowing clues, enchanted detective',
            'Space & Stars': 'nebula backgrounds, alien worlds, bioluminescent colors',
            'Underwater Kingdom': 'bioluminescent ocean, coral castles, flowing water light',
            'Epic Fantasy': 'sweeping epic landscape, dramatic lighting, ancient world',
            'Dark Magic': 'moody atmospheric, forbidden library, mysterious shadows',
            'Sci-Fi Adventure': 'futuristic world, neon lights, sleek technology',
            'Superhero Chronicles': 'cinematic comic style, dramatic skies, hero silhouette',
            'Dragon & Sword': 'high fantasy, ancient ruins, epic dragon scale detail',
            'Time & Portals': 'swirling portals, multiple time periods, glowing edges',
          // A custom "Other" genre (see intake-express.html) has no curated entry here —
          // fall back to whatever style text the parent typed instead of a generic
          // default, so the illustrations still reflect what they actually described.
          }[genre] || genreStyle || 'whimsical fantasy illustration, warm colors';

          const baseStyle = getIllustrationBaseStyle(age);
          const styleGuide = parseInt(age) <= 5
            ? `${baseStyle} Softer and gentler energy for a younger reader. ${genreVisual}`
            : parseInt(age) <= 9
            ? `${baseStyle} Bright, dynamic, colorful energy. ${genreVisual}`
            : `${baseStyle} Detailed, dramatic, cinematic energy. ${genreVisual}`;

          const result = {};
          const failures = [];

          // Reuse the preview's literal cover image if the customer already saw one —
          // same exact image, not just a freshly-generated same-looking-character cover.
          const existingUrls = await getIllustrationsFromRedis(storyId);

          // One private reference image anchors consistency for the cover and every
          // interior scene alike — reused across batches and across preview→upgrade
          // via its own long-lived Redis key, never regenerated as a side effect of
          // generating the cover.
          // Setting and characterPolicy are scene-only concerns a solo reference
          // portrait doesn't need (no scene, no other people in frame) — and
          // characterPolicy's "real person"/"identifiable individual" language
          // next to a named child's physical description tripped Gemini's safety
          // filter on a real order even in the fallback below, so it's dropped
          // from the primary prompt too rather than only the fallback.
          const referencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;
          const fallbackReferencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;
          const referenceBytes = await getOrCreateCharacterReference(storyId, referencePrompt, fallbackReferencePrompt);
          const companionBytes = await getOrCreateCompanionReference(storyId, friend);
          const inventedCompanionBytes = await getOrCreateCompanionReference(storyId, inventedCreatureDesc, 'inventedCreature', referenceBytes);
          // One reference image per named secondary human (family or friend)
          // with an explicit physical description — see parseIllustrationPeople.
          const illustrationPeople = parseIllustrationPeople(customDetails);
          const describedNames = illustrationPeople.map((p) => p.name);
          const namedPeopleRefs = (await Promise.all(
            illustrationPeople.map(async (p) => ({
              name: p.name,
              bytes: await getOrCreateCompanionReference(storyId, p.description, 'person', referenceBytes, p.name),
            }))
          )).filter((p) => p.bytes);

          // Settings that recur across 2+ images anywhere in the book — see
          // getOrCreateRoomReference for why only these get a persisted room
          // reference.
          const settingCounts = new Map();
          freshOutline.forEach((c) => {
            (c?.imageSettings || []).forEach((s) => {
              if (!s) return;
              settingCounts.set(s, (settingCounts.get(s) || 0) + 1);
            });
          });
          const recurringSettings = new Set(
            [...settingCounts.entries()].filter(([, n]) => n >= 2).map(([s]) => s)
          );

          for (const key of keys) {
            const [ciStr, subStr] = key.split('-');
            const ci = Number(ciStr);
            const sub = Number(subStr);
            const chap = freshOutline[ci];
            const rawPromptText = getChapterImagePrompt(chap, sub, `${name} on an adventure in ${city}`);
            // If the imagePrompts rule slipped and this moment implies a
            // second, UNDESCRIBED body in frame, swap in a safe solo
            // description instead (see getSafeScenePromptText).
            const promptText = getSafeScenePromptText(rawPromptText, name, describedNames);
            // Deterministic setting injection — see getChapterImageSetting's
            // comment for why this can't just rely on imagePrompts' own prose.
            const imageSetting = getChapterImageSetting(chap, sub);
            const settingLine = (imageSetting ? `Setting: ${city}, ${region} — specifically: ${imageSetting}.` : `Setting: ${city}, ${region}.`) + getBookSeasonLine(freshOutline);
            const clothingOverride = getBedSceneClothingOverride(promptText, imageSetting);
            const isCover = key === '0-0';
            const scenePrompt = `${styleGuide}. Scene: ${promptText} The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${isCover ? getCoverMoodPolicy() : ''}${clothingOverride}`;

            if (isCover && existingUrls['0-0']) {
              result['0-0'] = existingUrls['0-0'];
              console.log(`Image 0-0 reused from preview cover: ${existingUrls['0-0'].slice(0, 60)}`);
              continue;
            }

            try {
              const fallbackScenePrompt = `${styleGuide}. Scene: ${name} in a quiet, joyful moment during their adventure. The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${isCover ? getCoverMoodPolicy() : ''}${clothingOverride}`;
              const imgConfig = isCover ? { aspectRatio: "3:4", imageSize: "4K" } : { aspectRatio: "4:3", imageSize: "2K" };
              const roomBytes = (imageSetting && recurringSettings.has(imageSetting)) ? await getOrCreateRoomReference(storyId, imageSetting) : null;
              const gen = await callGeminiImageWithSafeRetry(referenceBytes, scenePrompt, fallbackScenePrompt, imgConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
              const peopleInScene = detectPeopleInScene(promptText, namedPeopleRefs);
              const regenerate = async (issues) => {
                const correctedScene = `${scenePrompt}\n\nIMPORTANT CORRECTION — a previous attempt at this exact scene got this wrong: ${issues} Make sure every character's apparent age and size relative to each other matches their reference images exactly.`;
                const retryGen = await callGeminiImageWithSafeRetry(referenceBytes, correctedScene, fallbackScenePrompt, imgConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
                return retryGen.bytes;
              };
              const verifiedBytes = await verifyAndRetry(gen.bytes, regenerate, referenceBytes, peopleInScene, storyId, key);

              const blob = await put(`illustrations/${storyId}/${key}.png`, verifiedBytes, {
                access: 'public',
                contentType: 'image/png'
              });
              result[key] = blob.url;
              console.log(`Image ${key} generated with character consistency (Nano Banana Pro, ${isCover ? '4K cover' : '2K'})`);
              await logImageCost(storyId, isCover ? "cover4K" : "interiorRealtime2K");
            } catch(err) {
              console.error(`Image ${key} failed: ${err.message}`);
              failures.push({ key, error: err.message });
            }
          }
          await saveIllustrationsToRedis(storyId, result);
          if (failures.length > 0) {
            await sendAlertEmail(
              `Illustration failures — ${childName}'s book (${storyId})`,
              `Batch ${b + 1}/${imgBatches}: ${failures.length}/${keys.length} images failed.\n\n` +
              failures.map(f => `${f.key}: ${f.error}`).join('\n')
            );
          }
          return { saved: Object.keys(result).length, failed: failures.length };
        });
      }

      }
    } else {
      console.log("Skipping illustrations");
      if (!process.env.GEMINI_API_KEY) {
        await sendAlertEmail(
          `Illustrations skipped — GEMINI_API_KEY missing`,
          `Order for ${childName} (storyId ${storyId}) is shipping with no illustrations because GEMINI_API_KEY is not set in the environment.`
        );
      }
    }

    // Diagnostic only — logs this story's accumulated Gemini/Claude call
    // counts and a rough dollar estimate (see IMAGE_COST_ESTIMATES) to Vercel
    // logs. Cumulative with the preview's own cost log, since preview and
    // full order share one storyId.
    await step.run("log-cost-estimate", async () => {
      await logCostSummary(storyId);
    });

    // Step: Build the full book PDF — not attached to any email, just a Blob URL,
    // so there's no attachment-size ceiling to worry about.
    const fullPdfUrl = await step.run("create-full-pdf", async () => {
      console.log(`Building full ${tier.chapCount}-chapter PDF for ${storyId}`);
      try {
        const chapters = await getChaptersFromRedis(storyId);
        const illustrationUrls = await getIllustrationsFromRedis(storyId);
        const pdfBase64 = await generatePDF(childName, chapters, childData, tier, illustrationUrls, outline);
        const blob = await put(`pdfs/${storyId}/full-book.pdf`, Buffer.from(pdfBase64, 'base64'), {
          access: 'public',
          contentType: 'application/pdf'
        });
        console.log(`Full book PDF uploaded to Blob: ${blob.url}`);
        return blob.url;
      } catch (e) {
        await sendAlertEmail(
          `Full book PDF generation failed — ${childName} (${storyId})`,
          `generatePDF/upload threw: ${e.message}`
        );
        throw e;
      }
    });

    // Save details the Lulu webhook and the approval flow below need, keyed by
    // storyId so they're reachable from a later, out-of-band request (an admin
    // clicking the approve link, or Lulu's own status webhook days from now).
    await step.run("save-order-metadata", async () => {
      await redisRequest("SET", [`fullbookurl:${storyId}`, fullPdfUrl, "EX", 2592000]);
      await redisRequest("SET", [`customeremail:${storyId}`, customerEmail || '', "EX", 2592000]);
      await redisRequest("SET", [`childname:${storyId}`, childName, "EX", 2592000]);
      // Label only ("Managing big feelings"), never the parent's notes — same
      // split the old inline survey step used. Saved here, not re-derived from
      // customDetails later, since lulu-webhook.js (which fires the event that
      // triggers the survey) never has childData, only Redis.
      await redisRequest("SET", [`milestonelabel:${storyId}`, (childData.milestone || '').split('. ')[0], "EX", 2592000]);
    });

    // Human review gate: an AI mistake (wrong companion animal, a hostile-looking
    // cover, a name that doesn't match what the family entered) is cheap to catch
    // here and expensive to catch after a physical book has been printed and
    // mailed. The review email includes the family's actual intake answers next
    // to the book link specifically so this catches factual mismatches, not just
    // "does it look okay."
    await step.run("send-approval-request", async () => {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const token = adminToken(storyId);
      const approveUrl = `https://www.growingminds.io/api/approve-print?storyId=${encodeURIComponent(storyId)}&token=${token}`;
      const { friend, city, region, milestone, age, genre, ethnicity } = childData;

      // Images that failed automatic age/size verification even after retries
      // (see verifyAndRetry) — surfaced here so the human reviewer checks just
      // these pages closely instead of the whole book.
      const flagged = await getFlaggedIllustrations(storyId);
      let flaggedUrls = {};
      if (flagged.length > 0) {
        const allUrls = await getIllustrationsFromRedis(storyId);
        flaggedUrls = flagged.reduce((acc, f) => {
          acc[f.key] = allUrls[f.key];
          return acc;
        }, {});
      }

      const { data, error } = await resend.emails.send({
        from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
        to: process.env.ADMIN_ALERT_EMAIL || "hello@growingminds.io",
        subject: `${flagged.length > 0 ? `⚠️ ${flagged.length} image${flagged.length > 1 ? 's' : ''} flagged — ` : '📖 '}Review needed — ${childName}'s book (${printQuality || 'standard'})`,
        html: `
          <div style="font-family:sans-serif;max-width:600px;margin:0 auto;color:#1a2e1f;">
            <div style="background:#2d6a4f;padding:1.5rem 2rem;border-radius:12px 12px 0 0;">
              <h1 style="color:#fff;margin:0;font-size:1.3rem;">📖 ${childName}'s book is ready for review</h1>
            </div>
            <div style="background:#fff;border:1px solid #e8f0e9;border-top:none;padding:1.5rem 2rem;border-radius:0 0 12px 12px;">
              <div style="font-size:.8rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#6b8f71;margin-bottom:.6rem;">What the family actually told us</div>
              <table style="width:100%;border-collapse:collapse;margin-bottom:1.5rem;">
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;width:140px;">Child</td><td style="padding:.4rem 0;font-weight:700;">${childName}, age ${age}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Ethnicity</td><td style="padding:.4rem 0;">${ethnicity || '(not specified)'}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Milestone</td><td style="padding:.4rem 0;">${milestone || '—'}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Hometown</td><td style="padding:.4rem 0;">${city || '—'}, ${region || '—'}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Companion</td><td style="padding:.4rem 0;">${friend && friend !== 'none' ? friend : '(none)'}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Genre</td><td style="padding:.4rem 0;">${genre || '—'}</td></tr>
                <tr><td style="padding:.4rem 0;color:#6b8f71;font-size:.85rem;">Print quality</td><td style="padding:.4rem 0;">${printQuality || 'standard'}</td></tr>
              </table>
              ${customDetails ? `
              <div style="margin-bottom:1.5rem;">
                <div style="font-size:.8rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#6b8f71;margin-bottom:.4rem;">Full intake answers</div>
                <div style="background:#f0faf3;border-left:3px solid #52b788;padding:.85rem 1rem;border-radius:0 8px 8px 0;font-size:.9rem;line-height:1.5;white-space:pre-wrap;">${customDetails.slice(0, 2000)}</div>
              </div>` : ''}
              ${flagged.length > 0 ? `
              <div style="margin-bottom:1.5rem;">
                <div style="font-size:.8rem;font-weight:800;letter-spacing:.08em;text-transform:uppercase;color:#b91c1c;margin-bottom:.4rem;">⚠️ Flagged by automatic review — check these first</div>
                <div style="background:#fef2f2;border-left:3px solid #b91c1c;padding:.85rem 1rem;border-radius:0 8px 8px 0;font-size:.9rem;line-height:1.6;">
                  ${flagged.map((f) => `<div style="margin-bottom:.5rem;"><strong>Image ${f.key}</strong>${flaggedUrls[f.key] ? ` — <a href="${flaggedUrls[f.key]}" style="color:#b91c1c;">view</a>` : ''}<br>${f.issues || '(no detail)'}</div>`).join('')}
                </div>
              </div>` : ''}
              <p style="margin:0 0 1.25rem;"><a href="${fullPdfUrl}" style="color:#2d6a4f;font-weight:700;">📄 Open the full book PDF →</a></p>
              <p style="color:#6b7280;font-size:.85rem;margin-bottom:1.5rem;">Check the story and illustrations against the details above — especially anything the model could invent (companion animal species, appearance, named people).</p>
              <p style="color:#b91c1c;font-size:.85rem;font-weight:700;margin-bottom:1.5rem;">⚠️ Clicking Approve & Send submits a real, chargeable print job to Lulu — there's no confirmation step after this.</p>
              <div style="text-align:center;">
                <a href="${approveUrl}" style="display:inline-block;background:#16a34a;color:#fff;font-family:sans-serif;font-size:1rem;font-weight:900;text-decoration:none;padding:.9rem 2.5rem;border-radius:12px;box-shadow:0 4px 14px rgba(22,163,74,0.35);">✅ Approve & Send</a>
              </div>
              <p style="font-size:.78rem;color:#b0c4b5;margin-top:1.5rem;border-top:1px solid #f0faf3;padding-top:.75rem;">Story ID: ${storyId} · Customer: ${customerEmail || 'n/a'} · No action in 7 days = the customer isn't notified and nothing prints — you'll get a reminder.</p>
            </div>
          </div>`
      });
      if (error) throw new Error(error.message || JSON.stringify(error));
      console.log(`Approval request sent for ${storyId} (id: ${data?.id})`);
    });

    // Step 6: Save full story to Airtable for training data
    await step.run("save-story", async () => {
      console.log(`Saving story to Airtable for ${childName}`);
      const allChapters = await getChaptersFromRedis(storyId);
      await saveStoryToAirtable(storyId, customerEmail, childName, childData, allChapters, printQuality || "standard");
    });

    // Wait up to 7 days for an admin to click "Approve & Send" — see
    // send-approval-request above for why this human check exists at all.
    const approval = await step.waitForEvent("wait-for-approval", {
      event: "book/approved",
      match: "data.storyId",
      timeout: "7d",
    });

    if (!approval) {
      await step.run("approval-timeout-alert", async () => {
        await sendAlertEmail(
          `Book approval overdue — ${childName} (${storyId})`,
          `No one approved ${childName}'s book within 7 days, so nothing was sent to print.\n\nReview it here: ${fullPdfUrl}\n\nStory ID: ${storyId}`
        );
      });
    } else {
      // No customer email here — the customer already got an order
      // confirmation from webhook.js, gets a tracking email from
      // lulu-webhook.js once Lulu ships it, and a digital copy of the full
      // book (sendFullBookPdfEmail, below) once it should have arrived. The
      // physical book is the deliverable; the PDF deliberately follows it,
      // not the other way around.
      // Submit the actual Lulu print job — only once a human has approved, and
      // only if Stripe actually collected a shipping address at checkout.
      await step.run("submit-lulu-print-job", async () => {
        if (!shippingAddress) {
          console.log(`No shipping address for ${storyId} — skipping Lulu submission`);
          await sendAlertEmail(
            `No shipping address — ${childName} (${storyId})`,
            `${childName}'s book was approved, but no shipping address was collected at checkout, so no print job was submitted. Customer: ${customerEmail || 'n/a'}`
          );
          return;
        }
        try {
          const illustrationUrls = await getIllustrationsFromRedis(storyId);
          const coverImageUrl = illustrationUrls['0-0'] || null;
          const quality = printQuality === 'premium' ? 'premium' : 'standard';

          // Re-read fullbookurl fresh from Redis rather than trusting the
          // fullPdfUrl closure variable from create-full-pdf, memoized back
          // when that step first ran — possibly days ago, before the admin
          // approval wait below. If an admin recovery tool (e.g. regenerating
          // missing illustrations) rebuilds the PDF and updates Redis while
          // this run is still paused at wait-for-approval, this step needs
          // to pick up that corrected URL once it resumes, not silently ship
          // the stale one. Falls back to the closure value only if the
          // Redis key is somehow gone.
          const liveFullPdfUrl = (await redisRequest("GET", [`fullbookurl:${storyId}`])) || fullPdfUrl;

          // Measure the real page count from the generated PDF — the cover's spine
          // width depends on it, and getting that wrong is a real print defect,
          // not just a cosmetic one.
          let pageCount;
          try {
            const pdfBytes = await fetchImageBytes(liveFullPdfUrl);
            const doc = await PDFDocument.load(pdfBytes);
            pageCount = doc.getPageCount();
          } catch (e) {
            console.warn(`Page count measurement failed, using tier estimate: ${e.message}`);
            pageCount = tier.chapCount * 5 + 4;
          }

          const coverUrl = await buildCoverPdf(storyId, childName, pageCount, coverImageUrl, quality);
          const job = await createLuluPrintJob({
            interiorUrl: liveFullPdfUrl,
            coverUrl,
            shippingDetails: shippingAddress,
            customerEmail,
            storyId,
            childName,
            printQuality: quality,
          });

          await redisRequest("SET", [`lulu-job:${storyId}`, String(job.id), "EX", 2592000]);
          await redisRequest("SET", [`lulu-job-story:${job.id}`, storyId, "EX", 2592000]);
          console.log(`Lulu print job created: ${job.id} for ${childName} (${storyId})`);

          const a = shippingAddress.address || {};
          await sendOrderNotification(
            `Sent to Lulu — ${childName}'s book (${quality})`,
            `${childName}'s book was submitted to Lulu for printing.\n\n` +
            `Lulu print job ID: ${job.id}\n` +
            `Story ID: ${storyId}\n` +
            `Print quality: ${quality}\n` +
            `Page count: ${pageCount}\n\n` +
            `Shipping to: ${shippingAddress.name || 'n/a'}, ${[a.city, a.state, a.postal_code].filter(Boolean).join(', ') || 'n/a'}\n` +
            `Customer email: ${customerEmail || 'n/a'}\n\n` +
            `Interior PDF: ${liveFullPdfUrl}\n` +
            `Cover PDF: ${coverUrl}\n\n` +
            `The customer gets a tracking email automatically when Lulu marks it shipped.`
          );
        } catch (e) {
          console.error(`Lulu order failed: ${e.message}`);
          await sendAlertEmail(
            `Lulu print submission failed — ${childName} (${storyId})`,
            `createLuluPrintJob threw: ${e.message}\n\nNothing was sent to print and the customer has not been told. Retry manually via api/lulu-jobs.js once fixed.`
          );
        }
      });
    }

    // Step 7: Clean up Redis and Blob storage
    await step.run("cleanup", async () => {
      await deleteChaptersFromRedis(storyId);
      // Delete illustration URLs from Redis and files from Blob
      try {
        const imgKeys = await redisRequest("KEYS", [`img:${storyId}:*`]);
        if (imgKeys && imgKeys.length > 0) {
          const urls = [];
          for (const k of imgKeys) {
            const url = await redisRequest("GET", [k]);
            if (url) urls.push(url);
            await redisRequest("DEL", [k]);
          }
          // Delete from Vercel Blob
          if (urls.length > 0) await del(urls);
        }
      } catch(e) { console.error("Illustration cleanup error:", e.message); }
      try {
        const refUrl = await redisRequest("GET", [`charref:${storyId}`]);
        if (refUrl) await del(refUrl);
        await redisRequest("DEL", [`charref:${storyId}`]);
      } catch(e) { console.error("Character reference cleanup error:", e.message); }
      await redisRequest("DEL", [`outline:${storyId}`]);
      console.log(`Cleaned up Redis and Blob for ${storyId}`);
    });

    // Post-order survey moved off this function entirely — see
    // sendPostOrderSurveyEmail below, triggered by the same book/shipped
    // event as sendFullBookPdfEmail. It used to fire a fixed 3 days after
    // payment, before the book had even shipped; now it waits for a real
    // signal (Lulu's SHIPPED status) instead of guessing.

    console.log(`✅ Complete for ${childName}`);
    return { success: true, childName, tier: tier.label };
  }
);

// ── PREVIEW CHAPTERS ($2.99 flow) ──
const generatePreviewChapters = inngest.createFunction(
  {
    id: "generate-preview-chapters",
    retries: 2,
    timeout: "45m",
    // Same catch-all as generate-story-order — fires once a run permanently fails,
    // regardless of which step caused it.
    onFailure: async ({ event, error }) => {
      const orig = event.data.event?.data || {};
      await sendAlertEmail(
        `Preview FAILED — ${orig.childName || 'unknown'} (${orig.storyId || 'unknown'})`,
        `generate-preview-chapters failed permanently after exhausting retries.\n\nstoryId: ${orig.storyId}\nchildName: ${orig.childName}\ncustomerEmail: ${orig.customerEmail}\n\nError: ${error?.name}: ${error?.message}`
      );
    }
  },
  { event: "story/preview.purchased" },
  async ({ event, step }) => {
    const { storyToken, childName, storyId, customerEmail, customDetails } = event.data;

    const childData = decodeStoryData(storyToken);
    if (!childData) throw new Error("Could not decode story token");
    if (customDetails) childData.customDetails = customDetails;

    const age = parseInt(childData.age);
    const tier = getStoryTier(childData.age);

    // Generate outline
    const outline = await step.run("generate-preview-outline", async () => {
      const result = await generateOutline(childData, tier);
      // Must still be here whenever the customer upgrades to the full book.
      await redisRequest("SET", [`outline:${storyId}`, JSON.stringify(result), "EX", STORY_DATA_TTL]);
      return result;
    });

    // Generate first 3 chapters only
    const chapters = await step.run("generate-preview-batch", async () => {
      const priorChapters = [];
      const newChapters = await generateChapterBatch(childData, outline, 0, 3, priorChapters, tier);
      await saveChaptersToRedis(storyId, [], newChapters);
      return newChapters;
    });

    // Generate cover illustration
    await step.run("generate-preview-cover", async () => {
      const { name, age, ethnicity, hair, hairLength, hairStyle, eye, city, region, genre, genreStyle, friend, customDetails } = childData;
      const charDesc = buildCharDesc(ethnicity, hair, hairLength, hairStyle, eye, age);
      // Only the primary character (and any secondary character with an explicit
      // physical description) gets drawn as a specific, identifiable individual —
      // see the same policy in the full-order illustration step for why.
      const illustrationDetails = extractIllustrationDetails(customDetails);
      const characterPolicy = `\n\nIMPORTANT — depicting people: Only ${name} should be drawn as a specific, identifiable individual with a consistent face and appearance. Any other named real person — parents, siblings, friends, classmates, a teacher, etc. — must be left OUT of the illustration entirely unless a physical description for them is explicitly given below. This overrides the scene description above: if that scene mentions, implies, or is about another person (friends celebrating with ${name}, a teacher listening to ${name}, classmates nearby, a group, etc.) and no physical description for them is given below, do NOT draw that person at all — not as a named figure, not as a generic faceless or turned-away figure, not as a blurred or out-of-focus shape in the background. Re-frame the shot to show only ${name} — their own action, reaction, or expression — and the setting, as if everyone else had been cropped out of frame, since any invented depiction risks looking nothing like the real person.${illustrationDetails ? `\n\nPhysical descriptions to match exactly for these people if they appear in the scene:\n${illustrationDetails}` : ''}`;
      // See the same policy in the full-order illustration step — pets are meant
      // to be drawn, but only matching whatever species/appearance was actually
      // established, never invented from scratch.
      const inventedCreatureDesc = outline[0]?.inventedCreatureCompanion;
      const companionPolicy = (friend && friend !== 'none'
        ? `\n\nCOMPANION RULE: ${name}'s established companion(s) — ${friend} — must be drawn to match exactly what's already established (species, breed, coloring, etc.) whenever they appear in a scene. Never substitute a different kind of animal or a different person than what's specified — for example, never draw a dog if the companion is a cat.`
        : '') + (inventedCreatureDesc
        ? `\n\nINVENTED CREATURE RULE: This story also has a separate magical creature invented for this story (not ${name}'s established companion, if any) — ${inventedCreatureDesc} — which must be drawn to match exactly this description (species/type, size, coloring, markings) every time it appears, never redesigned or substituted for a different creature.`
        : '');
      const genreVisual = {
        'Magic & Wizards': 'cozy cottage magic, glowing spell effects, warm candlelight',
        'Enchanted Forest': 'lush woodland, soft dappled light, fairy tale flora',
        'Friendly Dragons': 'bright colorful dragon, friendly fantasy world',
        'Animal Kingdom': 'cozy anthropomorphic animals, warm illustrated style',
        'Cozy Magic': 'studio ghibli inspired, warm town setting, everyday magic',
        'Unicorns & Magic': 'rainbow meadows, sparkle and shimmer, magical creatures',
        'Wizard Academy': 'magical boarding school, gothic architecture, warm torch light',
        'Dragon Rider': 'epic mountain vistas, dragon in flight, sweeping skies',
        'Enchanted Quest': 'classic fantasy landscape, portal worlds, magical kingdoms',
        'Superhero Origin': 'dynamic comic book style, action poses, bright colors',
        'Mystery & Magic': 'atmospheric fog, mysterious glowing clues',
        'Space & Stars': 'nebula backgrounds, alien worlds, bioluminescent colors',
        'Underwater Kingdom': 'bioluminescent ocean, coral castles, flowing water light',
        'Epic Fantasy': 'sweeping epic landscape, dramatic lighting, ancient world',
        'Dark Magic': 'moody atmospheric, forbidden library, mysterious shadows',
        'Sci-Fi Adventure': 'futuristic world, neon lights, sleek technology',
        'Superhero Chronicles': 'cinematic comic style, dramatic skies, hero silhouette',
        'Dragon & Sword': 'high fantasy, ancient ruins, epic dragon scale detail',
        'Time & Portals': 'swirling portals, multiple time periods, glowing edges',
      // Same custom-genre fallback as the full-order illustration step — see the
      // comment there.
      }[genre] || genreStyle || 'whimsical fantasy illustration, warm colors';
      const baseStyle = getIllustrationBaseStyle(age);
      const styleGuide = parseInt(age) <= 5
        ? `${baseStyle} Softer and gentler energy for a younger reader. ${genreVisual}`
        : parseInt(age) <= 9
        ? `${baseStyle} Bright, dynamic, colorful energy. ${genreVisual}`
        : `${baseStyle} Detailed, dramatic, cinematic energy. ${genreVisual}`;
      const chap = outline[0];
      const rawPromptText = getChapterImagePrompt(chap, 0, `${name} leaning forward mid-step, caught in a moment of discovery in ${city}`);
      // If the imagePrompts rule slipped and this moment implies a second,
      // UNDESCRIBED body in frame, swap in a safe solo description instead
      // (see getSafeScenePromptText).
      const promptText = getSafeScenePromptText(rawPromptText, name, parseIllustrationPeople(customDetails).map((p) => p.name));
      // Deterministic setting injection — see getChapterImageSetting's
      // comment for why this can't just rely on imagePrompts' own prose.
      const imageSetting = getChapterImageSetting(chap, 0);
      const settingLine = (imageSetting ? `Setting: ${city}, ${region} — specifically: ${imageSetting}.` : `Setting: ${city}, ${region}.`) + getBookSeasonLine(outline);
      const clothingOverride = getBedSceneClothingOverride(promptText, imageSetting);
      const scenePrompt = `${styleGuide}. Scene: ${promptText} The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${getCoverMoodPolicy()}${clothingOverride}`;
      try {
        // Same private-reference pattern as the full order — see getOrCreateCharacterReference.
        // This reference (and, once generated, the cover itself) both survive on their own
        // long-lived Redis keys, so the full order reuses this exact cover on upgrade.
        // Setting/characterPolicy dropped from the reference prompt — see the full-order
        // call site's comment for why (scene-only concerns that tripped Gemini's safety
        // filter on a real order, in both the primary prompt and the fallback alike).
        const referencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;
        const fallbackReferencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;
        const referenceBytes = await getOrCreateCharacterReference(storyId, referencePrompt, fallbackReferencePrompt);
        const companionBytes = await getOrCreateCompanionReference(storyId, friend);
        const inventedCompanionBytes = await getOrCreateCompanionReference(storyId, inventedCreatureDesc, 'inventedCreature', referenceBytes);
        const namedPeopleRefs = (await Promise.all(
          parseIllustrationPeople(customDetails).map(async (p) => ({
            name: p.name,
            bytes: await getOrCreateCompanionReference(storyId, p.description, 'person', referenceBytes, p.name),
          }))
        )).filter((p) => p.bytes);
        const fallbackScenePrompt = `${styleGuide}. Scene: ${name} in a quiet, joyful moment about to begin their adventure. The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${getCoverMoodPolicy()}${clothingOverride}`;
        // Settings that recur across 2+ of the preview's own chapters — see
        // getOrCreateRoomReference. This outline is the SAME one the full
        // order reuses verbatim on upgrade (see generate-outline's cache
        // check), so a reference created here is still correctly keyed and
        // reused later for any full-order scene sharing this exact setting.
        const previewSettingCounts = new Map();
        outline.forEach((c) => {
          (c?.imageSettings || []).forEach((s) => { if (s) previewSettingCounts.set(s, (previewSettingCounts.get(s) || 0) + 1); });
        });
        const roomBytes = (imageSetting && previewSettingCounts.get(imageSetting) >= 2) ? await getOrCreateRoomReference(storyId, imageSetting) : null;
        const gen = await callGeminiImageWithSafeRetry(referenceBytes, scenePrompt, fallbackScenePrompt, { aspectRatio: "3:4", imageSize: "4K" }, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes);
        const blob = await put(`illustrations/${storyId}/0-0.png`, gen.bytes, {
          access: 'public',
          contentType: 'image/png'
        });
        await saveIllustrationsToRedis(storyId, { '0-0': blob.url });
        console.log(`Preview cover uploaded (Nano Banana Pro, 4K): ${blob.url.slice(0, 60)}`);
        await logImageCost(storyId, "cover4K");
      } catch(e) {
        console.error(`Preview cover failed: ${e.message}`);
        await sendAlertEmail(
          `Preview cover failed — ${childName} (${storyId})`,
          `Gemini image generation failed for the $2.99 preview cover: ${e.message}`
        );
      }
    });

    // Diagnostic only — see the full-order log-cost-estimate step's comment.
    await step.run("log-cost-estimate", async () => {
      await logCostSummary(storyId);
    });

    // Generate PDF of 3 chapters
    const pdfUrl = await step.run("create-preview-pdf", async () => {
      const illustrationUrls = await getIllustrationsFromRedis(storyId);
      // Blob URLs straight through — see the create-pdf-v3 comment above.
      const pdfBase64 = await generatePDF(childName, chapters, childData, tier, illustrationUrls, outline);
      // Inngest caps a step's return value at 4MB — upload to Blob and return only the URL.
      const blob = await put(`pdfs/${storyId}/preview.pdf`, Buffer.from(pdfBase64, 'base64'), {
        access: 'public',
        contentType: 'application/pdf'
      });
      console.log(`Preview PDF uploaded to Blob: ${blob.url}`);
      return blob.url;
    });

    // Send email with PDF
    await step.run("send-preview-email", async () => {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const storyTitle = `${childName} and the ${getStoryTitle(outline, childData.milestone)}`;
      try {
        const pdfBase64 = (await fetchImageBytes(pdfUrl)).toString('base64');
      // The Resend SDK does NOT throw on API-level errors — it resolves normally
      // with { data: null, error }. Without this check, a rejected send (bad
      // recipient, domain issue, rate limit) logs as "sent" and is never caught.
      const { data: sendData, error: sendError } = await resend.emails.send({
        from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
        to: customerEmail,
        bcc: "purchase@growingminds.io",
        subject: `📖 Here are ${childName}'s first 3 chapters!`,
        attachments: [{ filename: `${childName}-preview.pdf`, content: pdfBase64 }],
        html: `
          <div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e;">
            <div style="background:#2d6a4f;padding:2rem;text-align:center;border-radius:12px 12px 0 0;">
              <h1 style="color:white;font-size:1.5rem;margin:0;">🌱 Growing Minds</h1>
            </div>
            <div style="background:#fefae0;padding:2rem;border-radius:0 0 12px 12px;border:1px solid #e5e7eb;">
              <h2 style="color:#2d6a4f;">${storyTitle}</h2>
              <p>The first 3 chapters of ${childName}'s story are attached — enjoy a taste of the adventure!</p>
              <p style="margin-top:1rem;color:#6b7280;font-size:.9rem;">Ready for the full ${tier.chapCount}-chapter story? Order the complete softcover book and it will be printed and shipped to your door.</p>

              <div style="text-align:center;margin:1.5rem 0;">
                <a href="https://www.growingminds.io/upgrade.html?sid=${storyId}&name=${encodeURIComponent(childName)}" style="display:inline-block;background:#f9c74f;color:#5c3d2e;font-family:sans-serif;font-size:1rem;font-weight:900;text-decoration:none;padding:.9rem 2rem;border-radius:12px;box-shadow:0 4px 14px rgba(249,199,79,0.4);">✨ Get the Full ${tier.chapCount}-Chapter Book →</a>
                <p style="font-size:.75rem;color:#9ca3af;margin-top:.5rem;">Your $2.99 is credited toward the full price</p>
              </div>

              <p style="color:#9ca3af;font-size:.78rem;margin-top:.75rem;text-align:center;">This link and ${childName}'s story stay active for 180 days from today — upgrade anytime in that window to pick up right where the preview left off.</p>
              <p style="color:#6b7280;font-size:.85rem;margin-top:1.5rem;">Questions? Email us at <a href="mailto:help@growingminds.io" style="color:#2d6a4f;">help@growingminds.io</a></p>
            </div>
          </div>
        `
      });
      if (sendError) throw new Error(sendError.message || JSON.stringify(sendError));
      console.log(`Preview email sent to ${customerEmail} (id: ${sendData?.id})`);
      } catch (e) {
        // Alert, then rethrow so Inngest's built-in retries still apply — an alerting
        // problem must never mask a delivery problem or suppress the retry.
        await sendAlertEmail(
          `Preview email failed — ${childName} (${storyId})`,
          `Preview email send threw: ${e.message}`
        );
        throw e;
      }
    });

    // Cleanup
    await step.run("cleanup-preview", async () => {
      // Do NOT delete story:${storyId} (chapters) or outline:${storyId} here — same
      // reasoning as the token/images below. The full order reuses this exact
      // outline and these exact chapters 1-3 on upgrade, instead of asking Claude to
      // write different prose from scratch for chapters the customer already read.
      // Both now carry their own STORY_DATA_TTL (180 days).
      // Do NOT delete img:${storyId}:* here — same reasoning. The full order's
      // illustration step looks up the preview's cover (and the character
      // reference) to reuse them; deleting them here meant every upgrade got a
      // mismatched cover generated from scratch instead of the one the customer
      // already saw. Illustration URLs now carry their own STORY_DATA_TTL too.
      try {
        await del(pdfUrl);
      } catch(e) { console.error("Preview PDF blob cleanup error:", e.message); }
      // Do NOT delete token:${storyId} here — webhook.js needs it to process the
      // upgrade purchase later, which reuses this same storyId. It already has its
      // own STORY_DATA_TTL from generate-preview.js; deleting it here meant every
      // upgrade purchase failed with "No storyToken found" the moment a customer
      // actually clicked through their preview email to buy the full book.
      console.log(`Cleaned up preview PDF blob for ${storyId}`);
    });

    // Follow-up reminder for previews that never upgrade — the story and upgrade
    // link stay live for STORY_DATA_TTL (180 days), so a nudge partway through
    // that window catches families who read the preview but forgot to act.
    await step.sleep("wait-before-upgrade-reminder", "4d");

    const alreadyUpgraded = await step.run("check-upgrade-status", async () => {
      // generateStoryOrder (order/completed) is the only thing that ever writes
      // printquality:{storyId} — an upgrade purchase reuses this exact preview
      // storyId, so its presence here means the customer already upgraded.
      const printQuality = await redisRequest("GET", [`printquality:${storyId}`]);
      return !!printQuality;
    });

    if (!alreadyUpgraded) {
      await step.run("send-upgrade-reminder-email", async () => {
        const resend = new Resend(process.env.RESEND_API_KEY);
        try {
          const { data, error } = await resend.emails.send({
            from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
            to: customerEmail,
            subject: `The rest of ${childName}'s story is waiting...`,
            html: `
              <div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e;">
                <div style="background:#2d6a4f;padding:2rem;text-align:center;border-radius:12px 12px 0 0;">
                  <h1 style="color:white;font-size:1.5rem;margin:0;">🌱 Growing Minds</h1>
                </div>
                <div style="background:#fefae0;padding:2rem;border-radius:0 0 12px 12px;border:1px solid #e5e7eb;">
                  <h2 style="color:#2d6a4f;">${childName} left off at a cliffhanger!</h2>
                  <p>The rest of the ${tier.chapCount}-chapter story — plus custom illustrations throughout and a printed softcover book — is ready whenever you are.</p>
                  <div style="text-align:center;margin:1.5rem 0;">
                    <a href="https://www.growingminds.io/upgrade.html?sid=${storyId}&name=${encodeURIComponent(childName)}" style="display:inline-block;background:#f9c74f;color:#5c3d2e;font-family:sans-serif;font-size:1rem;font-weight:900;text-decoration:none;padding:.9rem 2rem;border-radius:12px;box-shadow:0 4px 14px rgba(249,199,79,0.4);">✨ Get the Full ${tier.chapCount}-Chapter Book →</a>
                    <p style="font-size:.75rem;color:#9ca3af;margin-top:.5rem;">Your $2.99 is still credited toward the full price</p>
                  </div>
                  <p style="color:#9ca3af;font-size:.78rem;margin-top:.75rem;text-align:center;">${childName}'s story and this link stay active for 180 days from your preview purchase.</p>
                  <p style="color:#6b7280;font-size:.85rem;margin-top:1.5rem;">Questions? Email us at <a href="mailto:help@growingminds.io" style="color:#2d6a4f;">help@growingminds.io</a></p>
                </div>
              </div>
            `
          });
          if (error) throw new Error(error.message || JSON.stringify(error));
          console.log(`Upgrade reminder email sent to ${customerEmail} (id: ${data?.id})`);
        } catch (e) {
          await sendAlertEmail(
            `Upgrade reminder email failed — ${childName} (${storyId})`,
            `Upgrade reminder email send threw: ${e.message}`
          );
        }
      });
    }

    return { success: true, childName, chapters: 3 };
  }
);

// Fired by api/lulu-webhook.js once a print job genuinely transitions to
// SHIPPED (not on redelivery — that guard lives in lulu-webhook.js). Sends
// the customer a digital copy of their full book, deliberately AFTER the
// physical book should already be in their hands — a parent should unbox the
// printed book first, not get the whole story spoiled by email while the
// package is still in transit. fullPdfUrl/customerEmail/childName are passed
// in the event payload (read from Redis once, at SHIPPED time) rather than
// re-read here, so this doesn't depend on those 30-day-TTL'd keys still
// being there after the wait below.
const sendFullBookPdfEmail = inngest.createFunction(
  { id: "send-full-book-pdf-email", retries: 2 },
  { event: "book/shipped" },
  async ({ event, step }) => {
    const { storyId, childName, customerEmail, fullPdfUrl } = event.data;
    if (!customerEmail || !fullPdfUrl) {
      console.log(`send-full-book-pdf-email: missing customerEmail or fullPdfUrl for ${storyId}, skipping`);
      return;
    }

    // Lulu's own shipping estimate (see the tracking email in lulu-webhook.js)
    // is 5-10 business days from SHIPPED to arrival. Wait past that rather
    // than racing the mail truck — this is a fixed buffer, not real delivery
    // confirmation; see GROWINGMINDS_STATUS.md's scale backlog for the
    // carrier-tracking-based version of this that would replace it.
    await step.sleep("wait-for-delivery-window", "10d");

    await step.run("send-full-book-pdf-email", async () => {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const { data, error } = await resend.emails.send({
        from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
        to: customerEmail,
        subject: `📖 A digital copy of ${childName}'s book`,
        html: `
          <div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e;">
            <div style="background:#2d6a4f;padding:2rem;text-align:center;border-radius:12px 12px 0 0;">
              <h1 style="color:white;font-size:1.5rem;margin:0;">🌱 Growing Minds</h1>
            </div>
            <div style="background:#fefae0;padding:2rem;border-radius:0 0 12px 12px;border:1px solid #e5e7eb;">
              <h2 style="color:#2d6a4f;">A digital copy of ${childName}'s book</h2>
              <p>We hope ${childName}'s printed book has arrived and you've had a chance to read it together! As a bonus, here's a digital copy you can keep forever, share with family, or read on the go.</p>
              <div style="text-align:center;margin:2rem 0;">
                <a href="${fullPdfUrl}" style="display:inline-block;background:#2d6a4f;color:#fff;font-family:sans-serif;font-size:1rem;font-weight:900;text-decoration:none;padding:.9rem 2rem;border-radius:12px;box-shadow:0 4px 14px rgba(45,106,79,0.3);">📄 Open ${childName}'s book →</a>
              </div>
              <p style="color:#6b7280;font-size:.85rem;margin-top:1.5rem;">Questions? Email us at <a href="mailto:help@growingminds.io" style="color:#2d6a4f;">help@growingminds.io</a></p>
            </div>
          </div>`
      });
      if (error) throw new Error(error.message || JSON.stringify(error));
      console.log(`Full book PDF email sent to ${customerEmail} for ${storyId} (id: ${data?.id})`);
    });
  }
);

// Also fired by api/lulu-webhook.js on the same book/shipped event as
// sendFullBookPdfEmail above — a separate Inngest function rather than a
// second step in that one, so a failure in either email doesn't block the
// other. Used to fire a fixed 3 days after payment (a testing stopgap that
// could go out before the book had even shipped); now waits for the same
// real SHIPPED signal instead of guessing. Set DISABLE_POST_ORDER_SURVEY=true
// in Vercel to stop it without a redeploy.
const sendPostOrderSurveyEmail = inngest.createFunction(
  { id: "send-post-order-survey-email", retries: 2 },
  { event: "book/shipped" },
  async ({ event, step }) => {
    const { storyId, childName, customerEmail, milestoneLabel } = event.data;
    if (!customerEmail || process.env.DISABLE_POST_ORDER_SURVEY === 'true') {
      console.log(`send-post-order-survey-email: skipping for ${storyId} (no customerEmail or disabled)`);
      return;
    }

    // Same delivery-window reasoning as sendFullBookPdfEmail — give the
    // family time to actually read some of the book before asking how it's
    // going, rather than asking before it's even arrived.
    await step.sleep("wait-for-delivery-window", "10d");

    await step.run("send-post-order-survey-email", async () => {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const surveyUrl = `https://www.growingminds.io/post-order-survey?sid=${encodeURIComponent(storyId)}&name=${encodeURIComponent(childName)}&em=${encodeURIComponent(customerEmail)}&milestone=${encodeURIComponent(milestoneLabel || '')}`;
      const { data, error } = await resend.emails.send({
        from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
        to: customerEmail,
        subject: `How did ${childName}'s story go? 📖`,
        html: `
          <div style="font-family:sans-serif;max-width:560px;margin:0 auto;color:#1a1a2e;">
            <div style="background:#2d6a4f;padding:2rem;text-align:center;border-radius:12px 12px 0 0;">
              <h1 style="color:white;font-size:1.5rem;margin:0;">🌱 Growing Minds</h1>
            </div>
            <div style="background:#fefae0;padding:2rem;border-radius:0 0 12px 12px;border:1px solid #e5e7eb;">
              <h2 style="color:#2d6a4f;">How did ${childName}'s story go?</h2>
              <p>Thanks again for ordering ${childName}'s book! We'd love three quick answers about how it's going so far.</p>
              <p style="margin-top:1rem;">Did it keep them engaged? Did it help them think about their milestone? Would you recommend us to a friend?</p>
              <div style="text-align:center;margin:2rem 0;">
                <a href="${surveyUrl}" style="display:inline-block;background:#2d6a4f;color:#fff;font-family:sans-serif;font-size:1rem;font-weight:900;text-decoration:none;padding:.9rem 2rem;border-radius:12px;box-shadow:0 4px 14px rgba(45,106,79,0.3);">Share my feedback →</a>
              </div>
              <p style="color:#6b7280;font-size:.85rem;">Takes about 30 seconds. We read every response.</p>
              <p style="color:#6b7280;font-size:.85rem;margin-top:1.5rem;">Questions? Email us at <a href="mailto:help@growingminds.io" style="color:#2d6a4f;">help@growingminds.io</a></p>
            </div>
          </div>`
      });
      if (error) throw new Error(error.message || JSON.stringify(error));
      console.log(`Post-order survey email sent to ${customerEmail} for ${storyId} (id: ${data?.id})`);
    });
  }
);

// ── SERVE ──
const handler = serve({ client: inngest, functions: [generateStoryOrder, generatePreviewChapters, sendFullBookPdfEmail, sendPostOrderSurveyEmail] });
module.exports = handler;

// Named exports for admin recovery tools (e.g. api/recover-missing-illustrations.js)
// that need to reuse this file's internals without duplicating ~100 lines of
// prompt-building, retry, and Redis-helper logic. This file is still the Vercel
// request handler (module.exports is the function serve() returns, used as-is
// by Vercel) — these are just extra properties attached to that same function
// object, which Vercel ignores and a plain require() from another file can read.
Object.assign(handler, {
  getStoryTier,
  decodeStoryData,
  buildIllustrationPromptContext,
  getOrCreateCharacterReference,
  getOrCreateCompanionReference,
  parseIllustrationPeople,
  callGeminiImageWithSafeRetry,
  getIllustrationsFromRedis,
  saveIllustrationsToRedis,
  redisRequest,
  getChaptersFromRedis,
  generatePDF,
});

// ════════════════════════════════════════════
// STORY GENERATION
// ════════════════════════════════════════════

// Confirmed via two real test outlines for the same milestone type (different
// genres, default temperature 1.0): the model kept converging on the same plot
// skeleton regardless — an external object that reflects the hero's emotional/
// energy state, a parent revealing they had the exact same struggle, an
// apology-after-a-sports-mishap beat, a school-presentation climax. Nothing
// about those axes is pinned down by the other rules, so with no run-to-run
// memory to avoid repeating itself, the model just reaches for the same
// highest-probability default each time. Randomly pinning these specific axes
// in code — not leaving them to the model's own judgment — is what actually
// forces different outlines for similar inputs, rather than hoping a model
// already at temperature 1.0 will somehow diversify further on its own.
function pickStoryVarietyLines(name) {
  const devices = [
    `a physical object (not alive) that changes, reacts, or responds somehow to ${name}'s internal state — invented specific to this story's genre, never a generic unexplained trinket`,
    `an animal or creature companion (it does not have to be the established pet/companion) whose behavior visibly shifts in response to ${name}'s internal state`,
    `no external device, prop, or companion at all — ${name} learns to notice and name a specific internal physical sensation already occurring in their own body, with no magical or invented aid whatsoever`,
    `a specific repeated action or ritual (a phrase said aloud, a physical motion, a particular place returned to) rather than any object or creature`,
    `a peer or secondary character (not an adult, not the one established best friend) who has independently figured out a version of the same skill and becomes an unlikely model ${name} learns from by watching, not by being directly taught`,
  ];
  const mentorReveals = [
    `An adult in ${name}'s life may reveal, if it fits naturally, that they once struggled with something similar themselves.`,
    `No adult in this story reveals that they personally struggled with anything similar to ${name}'s milestone — do not invent a parallel struggle for a parent, teacher, or other adult. Any adult support in this story comes from attentive observation and care, not a shared personal history.`,
  ];
  const climaxSettings = [
    `a scheduled performance or presentation in front of a group (a class, a team, an audience)`,
    `a spontaneous, unplanned real-world moment with high personal (not public) stakes — nobody is watching or grading it, but it still matters enormously to ${name}`,
    `a hands-on collaborative project with a small group of peers, where the climax is about finishing or fixing something together rather than performing for an audience`,
    `a one-on-one moment with a single other character — not a group, not an audience`,
  ];
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  // Picked explicitly (not via the generic pick() helper) so the caller can
  // know whether this story is inventing its own creature companion — a
  // creature invented this way has no reference image the way an intake
  // "friend" field does (see getOrCreateCompanionReference), so generateOutline
  // needs to ask for a reusable visual description of it when this device is
  // chosen, confirmed necessary on a real order where an invented unicorn
  // came out a different size and design in nearly every scene it appeared in.
  const deviceIndex = Math.floor(Math.random() * devices.length);
  const isCreatureDevice = deviceIndex === 1;
  const lines = `

STORY DEVICE RULE: The way ${name}'s internal experience of the milestone becomes visible or trackable in this story must be: ${devices[deviceIndex]}

MENTOR BACKSTORY RULE: ${pick(mentorReveals)}

CLIMAX SETTING RULE: The climax of this story takes place in ${pick(climaxSettings)}`;
  return { lines, isCreatureDevice };
}

async function generateOutline(child, tier) {
  const { name, age, gender, hair, hairLength, hairStyle, eye, trait, favorite, friend, city, region, milestone, customDetails, genre, genreStyle } = child;
  const { lines: storyVarietyLines, isCreatureDevice } = pickStoryVarietyLines(name);
  const genderPronoun = gender === "girl" ? "she/her" : gender === "boy" ? "he/him" : "they/them";
  const hairDesc = buildHairDescriptor(hair, hairLength, hairStyle);
  const friendLine = friend && friend !== "none" ? `Companion (pet, friend, or sibling): ${friend}.` : "";
  const genreLine = genre ? `\nSTORY GENRE & STYLE: ${genre} — ${genreStyle}` : '';
  const customLine = customDetails ? `\n\nCRITICAL CUSTOM DETAILS — these must be followed precisely:\n${customDetails}\nIMPORTANT NICKNAME RULE: If a nickname is provided for any character, use ONLY that nickname — never invent a different one, never shorten it, never substitute it with another name. Characters may be referred to by their full name OR a provided nickname, but never a made-up alternative.` : "";
  // Only fires for milestones actually about big feelings/emotional regulation —
  // an emotion-gated ability mechanic (a sword that only glows when "happy," say)
  // silently teaches that positive emotions = power and everything else = weakness,
  // which is backwards for exactly this milestone.
  const bigFeelingsMilestone = /big feelings|frustration|anxiety|anger|meltdown|overwhelm/i.test(milestone);
  const emotionFramingLine = bigFeelingsMilestone ? `

EMOTIONAL FRAMING RULE: This milestone is about big feelings, so if the story gives ${name} any ability, power, or tool that responds to their emotional state, it must respond to whether ${name} is present, grounded, and connected — never simply to whether ${name} is "happy." Never frame it as "happy feelings make it stronger, other feelings make it weaker." ${name} should be allowed to feel angry, sad, or frustrated while the story treats those feelings as normal, not as a malfunction or a loss of ability. What restores or strengthens the ability is ${name} returning to a grounded, present state — through breathing, quiet time, or connection with someone else — never simply "cheering up" or "being happy again."` : '';

  // At this age, real coping happens mostly WITH a trusted adult present, not
  // independently — co-regulation is the developmentally typical pattern, and
  // that capacity for fully independent self-regulation isn't there yet.
  const youngReader = parseInt(age) <= 5;
  const coRegulationLine = youngReader ? `

YOUNG READER CO-REGULATION RULE: ${name} is ${age}, so a trusted adult is typically present and supportive when they work through a hard feeling, even though, per the ADULT ROLE RULE above, that adult must still never be the one who performs the decisive action that resolves the climax. Vary HOW that support shows up from one instance to the next — not the same sitting-close-and-breathing-together ritual every time; a quiet comment in passing, a shared task, a look, a question, humor, or simply staying nearby without much being said can all work just as well. Refer to this adult generically by their family role (Mom, Dad, a grandparent) unless the custom details below specifically name someone — never invent a new adult character (a new teacher, neighbor, or stranger) to fill this comforting role.` : '';

  // Structural beats scale with tier.chapCount rather than being hardcoded to
  // a 30-chapter book, so a shorter tier (e.g. age<=5's 21 chapters) still
  // gets a proportional intro/rising/climax/resolution shape instead of a
  // "Chapters 25-30" reference that no longer exists.
  const introEnd = Math.min(2, tier.chapCount - 1);
  const risingEnd = Math.max(introEnd + 1, Math.round(tier.chapCount * 0.5));
  const climaxEnd = Math.max(risingEnd + 1, Math.round(tier.chapCount * 0.8));

  const prompt = `You are a children's book author. Create a ${tier.chapCount}-chapter outline for a personalized ${tier.label}.

Hero: ${name}, age ${age}, ${genderPronoun}, ${hairDesc} hair, ${eye} eyes
NAMING RULE: Refer to the hero only as "${name}" and to any other named character only by the name given for them above. Do not invent, shorten, or substitute a nickname for anyone unless the custom details below explicitly provide one for that character — if they do, use exactly that nickname, consistently. A nickname belongs permanently to the one person it was given for — if the custom details say someone (e.g. a parent) calls ${name} by a nickname, that nickname refers ONLY to ${name} for the rest of the story. Never let it drift onto or start referring to the person who uses it, or to anyone else — that person keeps being called by their own name throughout.
UNNAMED PEOPLE RULE: Do not invent a name for any other child or person — a classmate, teammate, friend, neighbor, teacher, etc. — unless a name for that specific person or role was explicitly given in the custom details below. Refer to them generically instead ("a classmate," "one of her friends," "the boy next to her") rather than assigning an invented name like "Drew" or "Maya." The real child this story is written for will notice a specific invented name for someone who doesn't actually exist in their life, even though an unnamed, generic mention reads completely naturally.
PHYSICAL DESCRIPTION RULE: Only ${name} has a physical description you should use (given above). For every other named character — friends, siblings, classmates, anyone — do NOT invent or state any physical trait (hair color or style, eye color, height, build, clothing, etc.) unless the custom details below explicitly give that specific person a description. If someone has no description provided, refer to them only by name, personality, and actions — never guess what they look like.
SETTING RULE: Base ${name}'s real-world settings (home, school, daycare, an after-school program, sports/activities, a relative's house, etc.) on the "WHERE THEY SPEND TIME" section in the custom details below, if present — use only the settings listed there. Never invent a setting like summer camp, a specific program, or an activity that isn't listed there or clearly implied by the milestone itself. If no such section is given, keep settings to home and generic, unnamed everyday places rather than guessing.
PERSONALIZATION FOCUS RULE: You're given a lot of personalized details (favorites, family/friend facts, strengths, quirks, etc.) — don't try to work all of them into the plot with equal weight. Choose 3-5 of the most emotionally consequential ones (the ones most connected to the milestone and ${name}'s specific challenge) and build real plot weight around those. Everything else can appear as brief, light texture or be left out entirely — never force a detail in just because it was provided. Test: if removing a detail would make the story less emotionally meaningful, keep it central; if not, treat it as decoration. This does not apply to the FORBIDDEN/REQUIRED OUTCOME constraints, the nickname rule, the physical description rule, or the setting rule above, which must still be followed exactly.
Personality: ${trait}. Loves: ${favorite}. ${friendLine}
Hometown: ${city}, ${region} — use broad geography (landscape, weather, regional feel), never specific street names or addresses.
Milestone/theme: ${milestone}${genreLine}${customLine}

This is a full ${tier.chapCount}-chapter novel. Structure the arc like a proper novel in the ${genre || 'fantasy'} genre:
- Chapters 1–${introEnd}: Introduce ${name} and their everyday world, THEN ignite the central ${genre || 'fantasy'} adventure — something genuinely magical, extraordinary, or genre-defining must actually happen on the page during these chapters, not just be hinted at or promised for later. The adventure must already be underway by the time Chapter ${introEnd + 1} begins.
- Chapters ${introEnd + 1}–${risingEnd}: Rising action, complications, deeper adventures, setbacks
- Chapters ${risingEnd + 1}–${climaxEnd}: Climax builds, highest stakes, darkest moment
- Chapters ${climaxEnd + 1}–${tier.chapCount}: Resolution, triumph over the milestone, heartwarming ending

CHAPTER DENSITY RULE: Avoid giving consecutive chapters the identical shape. If your plan for several chapters in a row would each only consist of (a) ${name} carrying a feeling into an ordinary setting, (b) something making it harder, (c) returning home or to a trusted place to process it, (d) naming or explaining the feeling, and (e) a small magical/plot response to that naming — that is a sign too many chapters are repeating one loop, and the reader will start predicting the machinery instead of wondering what happens next. Combine some of these into fewer, fuller chapters that cover more emotional or plot ground at once, and let other chapters be driven by something other than restating this loop — a new complication, a relationship development, a genuine surprise, a piece of world-building. This is distinct from the EARLY PACING RULE below (which governs testing the new power in the first several chapters after the hook) — this rule applies to the emotional-processing rhythm across the rest of the book, roughly from the midpoint through the climax build.

EARLY PACING RULE: In the chapters immediately following the ${genre || 'fantasy'} hook (roughly Chapters 2–6), do not compress a whole sequence of escalating attempts, tests, or feats into a single chapter — a chapter where the hero tries the new power/adventure element five different ways and succeeds at each, arriving at a fully confirmed rule, advances several chapters' worth of plot in the space of one. Give each significant attempt its own room: one attempt, one partial or inconsistent result, then stop — sit with the not-knowing rather than chaining several successful escalating attempts back to back in the same chapter. Discoveries should also raise at least one new question before fully answering an old one — early results should be unreliable or incomplete rather than immediately yielding a clear, confirmed rule. The hook must still ignite and be clearly underway by Chapter 3 (per above), but "underway" means the hero is investigating and forming theories across multiple chapters, not that they've already run the full experiment and arrived at a fully solved rule by Chapter 2 or 3.

SINGLE CLIMAX RULE: The story must build to ONE escalating climax, not two separate crises. If the outline includes what feels like an earlier victory or resolution partway through Chapters 16–24, it must be explicitly a false or partial victory — something is still wrong, incomplete, or about to get harder — that directly causes or connects to the real, larger climax that follows. Never introduce a second, unrelated crisis (a new disaster, villain, or threat with its own separate cause) once an earlier one has already been resolved. Whatever ${name} and their allies built, learned, or gained in the first part of the climax must be exactly what's needed to solve the second, larger part — not a fresh problem requiring a different, unrelated solution.

MILESTONE CAUSALITY RULE: The milestone (${milestone}) must be the actual CAUSE of the story's main complications, not a feeling ${name} occasionally has alongside an otherwise-unrelated adventure. At least one major setback between Chapters 3–24 must happen BECAUSE of ${name}'s particular struggle with this milestone — not because of bad luck, a villain, or an external obstacle that would have gone wrong regardless of who ${name} was. And the eventual success in the climax must be a direct result of ${name} handling that specific struggle differently, not simply overcoming an unrelated obstacle while happening to feel better along the way.

PRACTICE-THEN-SUCCEED RULE: Before the climax, ${name} must genuinely attempt the same kind of response that eventually succeeds — the actual coping response, skill, or approach relevant to the milestone — at least once, in a lower-stakes moment, and have it fall short or only partly work. Don't skip straight from "the problem happens" to "the hero fully succeeds" — show them trying, falling short, feeling that disappointment, and only later, when it matters most, doing a fuller or more practiced version of that same response and having it work. This is distinct from an external setback (see MILESTONE CAUSALITY RULE) — it's specifically ${name} trying the real thing and it not fully working yet, not just something going wrong around them.

INTERPERSONAL MISTAKE RULE: Somewhere in the story, ${name}'s struggle with the milestone must cause them to treat another named character poorly — snapping at them, dismissing their help or idea, blaming them unfairly, or something similarly real — not just an internal setback for ${name} alone. ${name} must later notice this, recognize they were wrong, and actively repair it (an apology, an action that makes it right, a real acknowledgment) rather than the other character simply forgiving it without ${name} addressing it. This gives the milestone a second dimension: it's not just about ${name} feeling better, it's about what ${name}'s struggle costs the people around them.

TEAM CONTRIBUTION RULE: If the story includes named peer allies (friends, siblings, a team ${name} has built), at least one or two of them must make a specific, necessary contribution during the climax itself — not just cheer or celebrate afterward. Give each contributing ally something concrete tied to their established role or skill (they notice something crucial, solve a piece of the problem, provide something needed, keep ${name} steady in the moment) that the climax genuinely needs. ${name} should still be the one who takes the final decisive action (see ADULT ROLE RULE and IDENTITY RULE) — the goal is a hero who isn't the ONLY hero, not a hero who doesn't act.

PEER DEPTH RULE: If the story includes named peer allies, give each one at least one trait, moment, or detail that belongs to them as an individual — not just their functional role in the group (the analytical one, the energetic one, etc.). This could be a fear unrelated to the plot, a running joke, a disagreement with ${name} about something, or a vulnerability of their own — something that would still be true of them even if their job in the story were different.

ADULT ROLE RULE: Adults (parents, teachers, coaches, etc.) may comfort ${name}, keep them safe, offer tools, perspective, or a listening presence — but they must never perform the decisive action that resolves the climax or the milestone on ${name}'s behalf. Never have an adult explain the insight ${name} needed to reach themselves, physically solve the culminating problem, or rescue ${name} from the central challenge. ${name} must be the one who takes the decisive action — adults can be present and supportive around that moment, without being the ones who do it.

IDENTITY RULE: The final chapter must leave ${name} with a new belief about who they are, not a restated technique or lesson. Never end on ${name} (or anyone else) summarizing what to do next time or naming the coping trick/skill as the takeaway — instead, show ${name} facing a small, ordinary echo of the milestone and responding differently, or land on a single line of quiet realization about their own identity (e.g. "${name} was someone who came back," "${name} was a good friend now," "${name} didn't give up"). The technique (breathing, asking for help, practicing, whatever it was) can appear earlier in the story, but the last impression of the book must be about who ${name} has become, not what they learned to do.

TRUST THE METAPHOR RULE: Once this story's central fantasy mechanism (how the magic/power actually works) has been clearly established and demonstrated once, do not have characters, narration, or written notes re-explain that same underlying rule again in later chapters. Show ${name} applying, encountering, or struggling with it through action and consequence instead — trust the reader to recognize the mechanism without it being restated in words. Only revisit an explicit explanation if the story is deliberately revealing a genuinely NEW layer of understanding, not restating what's already established.

IMPORTANT: Customers only read Chapters 1–3 in the preview before deciding whether to buy the full book, so both the ${genre || 'fantasy'} hook and the milestone challenge must be clearly underway by the end of Chapter 3 — never save the inciting magical/adventure moment for Chapter 4 or later.

BASELINE RULE: Before the ${genre || 'fantasy'} hook ignites in Chapters 1–2, include one small, ordinary, non-magical moment showing ${name}'s typical reaction to the milestone trigger — something low-stakes and real (a correction from a parent, a suggestion from a friend, a small interruption) that shows their default response pattern, without resolving or transforming it yet. This gives the story a concrete "before" to measure growth against, rather than the reader's first exposure to the trigger-response pattern happening only inside the magical mechanism.

SCENE CONTINUITY RULE: Never open a chapter with a hard reset to a new setting just because time has passed (e.g. "the next day at school," "that weekend at camp") with nothing connecting it to what just happened. Every chapter must carry forward something concrete from the chapter before it — an unresolved problem, a goal ${name} is now pursuing, a question they need answered, or an emotion they're still working through — and that carried-forward thing is what puts ${name} in this chapter's setting, not mere timekeeping. If the location changes, the summary must make clear it changes because of what just happened, not simply because a new day or activity started.

ADVENTURE INTEGRATION RULE: The ${genre || 'fantasy'} adventure must not stay confined to a separate "adventure world" that ${name} visits and then cleanly leaves behind, resetting ordinary life back to mundane in between. Once ignited in Chapters 1–2, it follows ${name} home and stays active in their everyday settings (home, school, family, friends) for the rest of the book — a magic object lives in ${name}'s room, a power shows up at the dinner table, a consequence follows ${name} to school the next day, and so on, whatever fits this story. Ordinary life and the adventure should read as one continuous, escalating thing happening to ${name}, never as two separate categories of scene that alternate. By Chapters 25–30, the adventure's effects should be fully present in ${name}'s ordinary life rather than something wrapped up and left behind in a special separate place.
IMAGE COMPOSITION VARIETY RULE: Across the book's imagePrompts as a whole, don't let every single one default to the same close, static shot of ${name} performing a small gesture (sitting at a table, looking down at something, holding an object). Vary the shot type — include some wider, more environmental shots too: a fuller view of the setting itself, ${name} shown full-body in a bigger space, or a wide establishing view of the surrounding landscape (mountains, foothills, the town, a yard, a park) rather than only close-in framing. Favor open or public settings (outdoors, a yard, a park, a landscape view) for these wider shots over a specific private interior (the inside of their actual house or classroom), since a specific private space is always an illustrator's invention and a wide shot of one risks looking more wrong than a close, atmospheric one. A genuinely climactic, high-stakes, or emotionally pivotal chapter is a good candidate for one of these wider or more dramatic compositions rather than the same close framing used elsewhere.
${emotionFramingLine}${coRegulationLine}
${storyVarietyLines}

You MUST return EXACTLY ${tier.chapCount} chapters — no more, no fewer.

Return ONLY a valid JSON array of EXACTLY ${tier.chapCount} objects. Each object must have:
- "title": chapter title WITHOUT chapter number (4-6 words, evocative e.g. "The Day Everything Changed")
- "carriesForward": one sentence naming the specific problem, goal, question, or emotion carried over from the previous chapter that drives this chapter's events (for Chapter 1, describe the everyday-world hook that pulls the reader in instead)
- "summary": 2-3 sentence summary of what happens, written so it clearly follows from "carriesForward" rather than starting a fresh, disconnected scene
- "imagePrompts": an array of EXACTLY ${tier.imagesPerChap} one-sentence description(s) of key visual moments in this chapter${tier.imagesPerChap > 1 ? ` — prefer genuinely DIFFERENT beats from this chapter's events (e.g. an early moment, a middle moment, a later moment) over minor variations of one pose` : ''}. Every single one must describe something that actually happens in THIS chapter's own events, grounded in its summary above — never a scene from a later chapter, a preview of an adventure still to come, or generic adventure/magical imagery invented just to fill a slot. If this chapter's real events don't contain ${tier.imagesPerChap} genuinely distinct visual beats (a short, quiet chapter early in the book, say, before the adventure has ignited), it's better to show two different moments or angles of the SAME real event than to invent something that isn't actually in the chapter. Each one written as ${name} actively mid-action or mid-discovery (leaning forward, reaching, running, pointing, reacting) with a clear direction of gaze — never ${name} simply standing, posing, or smiling at the viewer. PEOPLE IN FRAME: a named person who has an explicit physical description in the "Illustration details" lines within the custom details below (an illustrator can draw them reliably from that) may appear directly in this visual description, including interacting with ${name} — write what they're doing together naturally, by name. Anyone else — anyone without a physical description given there, including unnamed classmates, teachers, or background figures — must still be left out of this visual description entirely: describe ONLY ${name} and the setting/action. If a moment involves one of these undescribed people, frame it as ${name}'s own reaction or action in response to them (what ${name} is doing, reaching for, looking at) rather than describing that person's presence, face, or appearance — an illustrator cannot draw a real, undescribed person's likeness from a chapter summary alone. This also means avoiding any action that implies a second UNDESCRIBED body in frame even without naming one — a high five, a hug, holding hands, and similar two-person contact with someone who has no description. Describe ${name}'s own gesture or expression alone instead (reaching a hand out, a wide smile, a relieved exhale) — if the moment truly only makes sense with two people pictured together and neither has a description, pick a different beat from the chapter instead.
- "imageSettings": an array of EXACTLY ${tier.imagesPerChap} short phrases, one per imagePrompt in the same order — each naming that image's specific physical location, time of day, and weather/season (e.g. "the snowy field behind school, late winter afternoon, overcast" or "Julianna's kitchen, morning, warm indoor light"). CRITICAL: when two or more of this chapter's images depict beats of what is really one continuous scene (the same characters, the same conversation or magical event, only seconds or minutes apart), their imageSettings entries must be the EXACT SAME STRING, copied verbatim — not just similar wording. Only use a different imageSettings string when the story has genuinely moved to a different place or time (a real scene change, a time skip). This is a separate, short, factual phrase — not a restatement of the action in imagePrompts. CROSS-CHAPTER RECURRING SETTING RULE: this same requirement also applies ACROSS THE WHOLE BOOK, not just within one chapter — whenever a later chapter's image returns to the same real-world location already used earlier (${name}'s bedroom, kitchen, classroom, etc.), at the same time of day/season, its imageSettings string for that image must be the EXACT SAME STRING as the earlier chapter's, copied verbatim, down to every physical detail (wall color, furniture, layout) — never a freshly reworded description of "the same" room. Decide each such recurring location's one canonical descriptive phrase the first time it's used, specific and concrete enough that an illustrator could redraw the identical room from the words alone (e.g. "Julianna's bedroom — pale yellow walls, a white canopy bed with a star-quilted blanket, a round braided rug, a window seat with striped cushions, morning light"), and reuse that exact phrase verbatim every time the story returns to that same room at that same time of day. Only write a new, equally concrete phrase for that same room when the story has genuinely moved to a different time of day there (e.g. the same bedroom at night) — and still reuse THAT phrase verbatim for every later image at that room/time combination. A genuinely different room (a different room in the same house, a different building) needs its own distinct, equally concrete phrase, reused the same way whenever it recurs.

The Chapter 1 object only must ALSO include:
- "bookSubtitle": a short, distinctive 2-4 word title capturing THIS story's specific invented adventure or hook (e.g. "Balloon Blaster," "The Whispering Woods," "Rocket to the Stars") — it becomes the book's title as "${name} and the [bookSubtitle]." It must be specific to what actually happens in this story, never a generic phrase like "Big Adventure" and never just a restatement of the milestone (${milestone}).
- "season": pick exactly ONE real season for the ENTIRE book (consistent with ${city}, ${region}, and whatever time of year Chapter 1 itself establishes) and describe it in one short, concrete, factual phrase naming its visual markers — foliage/ground cover, light quality, temperature cues (e.g. "late autumn — bare to gold-leaved trees, crisp cold light, frost possible, no snow, no green summer growth or spring flowers"). This single phrase is the book's fixed season for every single illustration, interior and cover alike — the story's whole timeline must fit within this one season (weeks, at most a couple of months), never drifting into a different season as the book progresses.
- "deviceBehaviorRule": one sentence establishing a clear, consistent rule for how this story's central magical mechanism (whatever object, ability, or creature power the STORY DEVICE introduces) visibly behaves differently at different points in the story, tied directly to ${name}'s emotional or narrative progression — decided once here, not left to vary chapter by chapter. State specifically what causes a bigger/more dramatic manifestation versus a smaller/calmer one (e.g. "it glows softly for small moments of courage, pulses and sends out light for bigger ones, and in the climax its light fully transfers into ${name} as the ultimate expression of how far she's come"). Every later chapter's description of this mechanism's behavior must follow this exact rule rather than inventing a new, unexplained manifestation just because a moment feels dramatic.
${isCreatureDevice ? `- "inventedCreatureCompanion": a short, specific visual description of the new magical creature/animal this story's STORY DEVICE introduces — species or creature type, size relative to something concrete (e.g. "no taller than a housecat"), coloring, and any distinguishing feature. Written the same concise way a physical description is written, so an illustrator can draw it identically every time it appears in the story. This is a NEW creature invented for this story${friend && friend !== 'none' ? `, separate from the already-established companion (${friend})` : ''} — never reuse another animal or object already mentioned elsewhere in this outline.` : ''}

No markdown, no explanation, just the JSON array.`;

  // 6000 was too tight for 30 chapters even with a single imagePrompt per
  // chapter — caused mid-string JSON truncation, silently falling back to
  // generic chapters. Scaled up further for tier.imagesPerChap > 1, since
  // each extra prompt per chapter (×30 chapters) adds real output length.
  const raw = await callClaude(prompt, 12000 + (tier.imagesPerChap - 1) * 3000);
  try {
    // Strip markdown, find the JSON array
    let cleaned = raw.replace(/```json|```/g, "").trim();
    // Find first [ and last ] to extract just the array
    const start = cleaned.indexOf('[');
    const end = cleaned.lastIndexOf(']');
    if (start !== -1 && end !== -1) {
      cleaned = cleaned.slice(start, end + 1);
    }
    const parsed = JSON.parse(cleaned);
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("Outline response was not a valid array");
    if (parsed.length < tier.chapCount) {
      // Never pad a short outline with generic filler chapters — see the comment
      // in the catch block below for why this throws instead.
      throw new Error(`Outline returned only ${parsed.length} of ${tier.chapCount} required chapters`);
    }
    if (parsed.length > tier.chapCount) {
      // Trimming extras is safe — every chapter here is still real, personalized
      // content from Claude, just more than needed.
      console.warn(`Outline returned ${parsed.length} chapters, expected ${tier.chapCount} — trimming extras`);
      return parsed.slice(0, tier.chapCount);
    }
    return parsed;
  } catch(e) {
    // Never fall back to generic placeholder chapters ("Chapter 1", "Part 1 of
    // NAME's adventure") — a customer's book must be built from a real,
    // personalized outline or not at all. Throwing here lets Inngest retry this
    // step automatically, and if it still fails after exhausting retries, the
    // function's onFailure handler sends a real alert with the customer's info,
    // so the order can be manually re-run instead of silently shipping a
    // generic, unpersonalized book.
    console.error("Outline generation/parse failed:", e.message);
    throw new Error(`Outline generation failed: ${e.message}`);
  }
}

// ════════════════════════════════════════════
// BATCH CHAPTER GENERATION
// ════════════════════════════════════════════

async function generateChapterBatch(child, outline, startIdx, endIdx, priorChapters, tier) {
  const { name, age, gender, hair, hairLength, hairStyle, eye, trait, favorite, friend, city, region, milestone, customDetails } = child;
  const genderPronoun = gender === "girl" ? "she/her" : gender === "boy" ? "he/him" : "they/them";
  const hairDesc = buildHairDescriptor(hair, hairLength, hairStyle);
  const friendLine = friend && friend !== "none" ? `Companion: ${friend}.` : "";

  // Full outline for arc awareness
  const arcContext = outline.map((c, i) =>
    `  Chapter ${i + 1}: "${c.title}" — ${c.summary}`
  ).join('\n');

  // Prior context — just use outline summaries, not full chapter text, to keep prompt size consistent
  const priorText = priorChapters.length > 0
    ? `\n\nWhat has happened so far (chapter summaries):\n` +
      outline.slice(0, startIdx).map((c, i) =>
        `  Chapter ${i + 1}: ${c.title} — ${c.summary}`
      ).join('\n')
    : "";

  // Chapters to write in this batch — carriesForward tells the model exactly what
  // problem/goal/question/emotion this chapter must open by continuing, so scene
  // changes read as caused by what just happened rather than a fresh reset.
  const batchOutline = outline.slice(startIdx, endIdx).map((c, i) => {
    const imagePrompts = Array.isArray(c.imagePrompts) ? c.imagePrompts : [];
    const imageLines = imagePrompts.length
      ? `\n  Illustrated moments (insert one [[IMG]] marker right after the sentence depicting each, in this exact order, nowhere else): ${imagePrompts.map((p, pi) => `(${pi + 1}) ${p}`).join('  ')}`
      : '';
    return `Chapter ${startIdx + i + 1}: "${c.title}"\n  Carries forward: ${c.carriesForward || '(continues directly from the previous chapter)'}\n  What happens: ${c.summary}${imageLines}`;
  }).join('\n');

  const isLastBatch = endIdx >= outline.length;

  // "Show don't tell" is good craft for an older reader, but research on preschool
  // emotional literacy favors the opposite — explicitly naming a feeling is part of
  // how kids that age actually build emotional vocabulary. Flipping this uniformly
  // for older readers would read as preachy, so it only applies at age <= 5.
  const emotionRule = parseInt(age) <= 5
    ? `- EMOTION NAMING RULE: Because this is for a very young reader, it's fine — even good — to name the feeling plainly alongside showing it physically. Example: "Benjamin felt angry. His fists clenched and his ears went hot." Naming the emotion directly helps a young child build their own emotional vocabulary; don't rely on physical description alone to carry it.`
    : `- CRITICAL WRITING RULE: Never explain what a character is feeling. Show it through physical detail, action, and dialogue only. Wrong: "Benjamin felt angry." Right: "Benjamin's ears went hot. His fists clenched. He walked away without saying anything." Trust the reader to understand.`;

  const customLine = customDetails ? `\n\nCRITICAL CUSTOM DETAILS — these MUST be followed exactly in every chapter:\n${customDetails}\nPay special attention to any nicknames — use them EVERY time that character is addressed or referenced. Never use a different name for a character who has been given a nickname.` : "";

  const prompt = `You are writing chapters ${startIdx + 1}–${endIdx} of a personalized children's ${tier.label}.

HERO: ${name}, age ${age}, ${genderPronoun}, ${hairDesc} hair, ${eye} eyes
NAMING RULE: Refer to the hero only as "${name}" and to any other named character only by the name given for them. Do not invent, shorten, or substitute a nickname for anyone unless the custom details below explicitly provide one for that character — if they do, use exactly that nickname, consistently. A nickname belongs permanently to the one person it was given for — if the custom details say someone (e.g. a parent) calls ${name} by a nickname, that nickname refers ONLY to ${name} for the rest of the story. Never let it drift onto or start referring to the person who uses it, or to anyone else — that person keeps being called by their own name throughout.
UNNAMED PEOPLE RULE: Do not invent a name for any other child or person — a classmate, teammate, friend, neighbor, teacher, etc. — unless a name for that specific person or role was explicitly given in the custom details below. Refer to them generically instead ("a classmate," "one of her friends," "the boy next to her") rather than assigning an invented name like "Drew" or "Maya." The real child this story is written for will notice a specific invented name for someone who doesn't actually exist in their life, even though an unnamed, generic mention reads completely naturally.
PHYSICAL DESCRIPTION RULE: Only ${name} has a physical description you should use (given above). For every other named character — friends, siblings, classmates, anyone — do NOT invent or state any physical trait (hair color or style, eye color, height, build, clothing, etc.) unless the custom details below explicitly give that specific person a description. If someone has no description provided, refer to them only by name, personality, and actions — never guess what they look like.
Personality: ${trait}. Loves: ${favorite}. ${friendLine}
Setting: ${city}, ${region} — use the city name and regional geography (mountains, rivers, weather, landscape) naturally, but NEVER use specific street names, addresses, or neighbourhood names.
${customLine}
${arcContext}
${priorText}

NOW WRITE these ${endIdx - startIdx} chapters in order:
${batchOutline}

RULES:
- Write all ${endIdx - startIdx} chapters back to back
- NAMES: Never invent a nickname for ${name} or any other character. Use only the names given above, or a nickname only if the custom details explicitly supplied one — and that nickname always means ${name}, never whoever is speaking it or anyone else, in every chapter.
- UNNAMED PEOPLE: Never invent a name for a classmate, teammate, friend, neighbor, teacher, or any other person who wasn't given a name in the custom details. Refer to them generically ("a classmate," "her friend," "the teacher") instead — an invented specific name is the one thing the real child will immediately recognize as made up, since no one by that name actually exists in their life.
- APPEARANCE: Never invent a physical trait (hair, eyes, height, build, clothing) for a named character who wasn't given one in the custom details — not even a small, throwaway detail. Only describe what was explicitly provided.
- Each chapter: ${tier.minWords}–${tier.maxWords} words, ending on a natural story beat
- IMAGE MARKER RULE: Each chapter above lists its "Illustrated moments" in order. Insert the literal marker [[IMG]] immediately after the sentence in your prose where that exact moment happens — one marker per listed moment, in the same order they're listed, nowhere else. Never add extra markers, skip one, reorder them, or place two markers next to each other. If a chapter lists no illustrated moments, include no markers in it.
${emotionRule}
- Each chapter starts with "Chapter N: Title" on its own line, then a blank line, then the story
- Maintain the exact same characters, setting, and tone throughout
- Each chapter flows naturally from the last — no new unrelated premises
- SCENE LOGIC: Every scene must make physical sense. Characters must be in locations that make sense for the time of day and story context. If a character wakes up, they wake up in their bed. If they are at school, they arrived there. Never have a character inexplicably appear somewhere without getting there first.
- SETTING DETAIL: When describing a real-world place ${name} spends time in (classroom, gym, cafeteria, etc.), keep it general and atmospheric — never invent specific physical layout details (how many desks or tables, their arrangement, room shape, decorations) that could differ from the real place. Say "his classroom" or "the noisy classroom," not "six tables arranged in a horseshoe."
- SCENE CONTINUITY: Open each chapter by picking up the "Carries forward" thread listed for it above — the same unresolved problem, goal, question, or emotion the previous chapter left off on. Don't open with an unexplained new setting or a "the next day at ___" reset with nothing connecting it to what just happened; if the location changed, a sentence or two should make clear why it changed now, driven by what just happened, not just because time passed. When a chapter returns to a previously-established setting (home, the basement, the kitchen, etc.), ground the reader with one brief orienting phrase near the start of the scene — a familiar, already-established detail (the kitchen light, a pet, the stairs) works well — before moving into the chapter's actual action or dialogue.
- TIME SKIPS: Whenever time passes between where one chapter ends and the next begins — even just to that night or the next morning — mark the jump explicitly with a transition phrase or short sentence ("That night, ...", "The next morning, ...", "By the time he got home, ..."). Never cut straight into a new time or place and expect the reader to infer how much time passed or how the character got there. This applies within a single chapter too, not just between chapters — if the chapter itself skips forward partway through (recess to bedtime to the next morning, say), mark each jump the same way rather than chaining scenes back to back with no signal the clock moved. Wrong: a chapter ending at recess, and the next one opening "Benjamin had tried to go to sleep..." with no sentence marking that a new day has begun. Right: "That night, Benjamin tried to go to sleep..." — one short phrase is enough, but it must be there every time the timeline jumps.
- TRUST THE METAPHOR: Once the story's central mechanism has been clearly explained once in an earlier chapter, don't have this chapter's characters or narration re-explain the same underlying rule in words again — show it through action and consequence instead. Only add new explanation if it reveals a genuinely new layer of understanding beyond what's already established.
${outline[0]?.deviceBehaviorRule ? `- DEVICE BEHAVIOR CONSISTENCY RULE: this story's central magical mechanism has one established behavior-progression rule, decided once in the outline: ${outline[0].deviceBehaviorRule} Any time this chapter shows it behaving differently than before, that difference must follow this exact rule — never invent a new, unexplained manifestation (a new color, shape, sound, or effect) just because a moment feels dramatic. The reader should be able to tell WHY it's behaving this way, based on this rule.` : ''}
- VARY THE TRIGGER RESPONSE: Each time ${name} experiences the milestone trigger, vary the specific physical or behavioral manifestation instead of repeating the identical cue checklist every time (e.g., don't always describe heat rising, jaw tightening, and feet grounding, in that order, every single time). Draw from a range of real reactions — talking faster, going quiet and not hearing what's said, hands going rigid, wanting to leave the room, replaying what he wishes he'd said, avoiding eye contact, and so on — so each instance feels like a distinct real moment, not a repeating mechanism. The underlying pattern (trigger, dysregulation, reconnecting, responding differently) can stay consistent even as the specific details vary.
- VARY THE FEELING VOCABULARY: Embodied emotion — translating a feeling into a physical sensation (a tight throat, a heavy chest, a dropping stomach, a held breath, cold hands) — is a genuinely good technique and should keep being used. The problem is relying on the exact same site and phrasing every time (e.g. always "something shifting in ${name}'s chest") until it reads as a tic instead of a technique. Rotate which physical sensation and body location carries the feeling from instance to instance — chest, throat, stomach, breath, hands, shoulders, ears, the back of the knees — so no single phrase repeats more than once or twice across the whole book. Not every feeling needs embodied description either — let some come through entirely in action, dialogue, or an external physical reaction instead.
- TRUST THE IMAGE: Don't chain a full explanatory sequence — a physical sensation, a comparison to something familiar, an explanation of the comparison, a statement of what it emotionally means, and ${name} reflecting on that meaning — every time a feeling shows up. Done repeatedly, that cascade reads as an adult interpreting the child's experience rather than the child living it. Reserve that full treatment for at most one or two of the chapter's most important emotional beats; everywhere else, let a single image stand without unpacking it, or let ${name} simply act — set something down, look away, exhale — and end the moment there, unexplained. Avoid: "She felt something — not the hum of not-quite-right-yet, but something warmer than that. Something waiting." Prefer, most of the time: "She looked at the drawing for a long moment. Then she set the marker down and went to find her shoes."
- SHOW THE PAYOFF: If a chapter spends real buildup on ${name} working up to say or do one specific thing (a presentation, an apology, an answer, a confession, a request), the reader must actually get to see or hear that exact moment happen on the page — the specific words ${name} says, or the specific action — not just a summary that it happened or how it went afterward. Wrong: "${name} stood up and, even though her voice shook, she told the class about her drawing, and they loved it." Right: dramatize the actual moment — give ${name} real, specific lines of dialogue or a concrete described action in the scene itself, imperfect and halting if that fits the buildup, rather than skipping past it to the reaction. The buildup is only worth it if the reader gets to watch the thing itself happen, not just hear that it did.
- Writing style: ${parseInt(age) <= 5 ? "Warm, read-aloud, short paragraphs. Lyrical and sensory for a few key moments only — plain and direct the rest of the time, not reaching for a poetic comparison every time a feeling appears." : parseInt(age) <= 9 ? "Engaging, age-appropriate. Mix of action, humor, emotion." : "Rich vocabulary, complex emotions. Feels like a real middle-grade novel."}
${isLastBatch ? `- The final chapter must resolve the milestone beautifully with warmth and hope, and must land on an identity statement about who ${name} has become — never end on ${name} or anyone else summarizing a technique or lesson ("remember to take a breath," "now I know to ask for help"). Show it through action (a small, ordinary echo of the milestone handled differently) or a single quiet line of realization about who ${name} is now, not what they learned to do.` : ""}
- SAFETY: This is a children's book. Never include swear words, sexual content, or graphic violence. Unnamed side characters may have negative attitudes, rivalry, or conflict — this makes for a better story. However, ${name}${child.friend && child.friend !== 'none' ? ` and ${child.friend.split(' ')[0]}` : ''} must always be portrayed positively and with dignity. All stories must resolve with hope and warmth.

Write all ${endIdx - startIdx} chapters now. Nothing else.`;

  const raw = await callClaude(prompt, tier.maxTokensPerChap * (endIdx - startIdx) + 500);

  // Split the response into individual chapters
  const chapTexts = raw.split(/(?=Chapter \d+:)/g).filter(c => c.trim());
  
  // Make sure we got the right number — pad or trim if needed
  while (chapTexts.length < endIdx - startIdx) {
    chapTexts.push(`Chapter ${startIdx + chapTexts.length + 1}: The Adventure Continues\n\nThe story continued on...`);
  }
  
  return chapTexts.slice(0, endIdx - startIdx);
}

// Gemini returns a 503 "This model is currently experiencing high demand..."
// during real capacity spikes — transient, not specific to any one prompt.
// Without a retry here, that single overload kills the ENTIRE illustration
// step (every image in the book, including the character reference that
// every other image depends on), not just the one request that happened to
// land during the spike. This is exactly what took down Imogen's order
// (storyId story_1792075662270_pailm...) on 2026-10-15.
function isGeminiOverloadError(message) {
  return /high demand|UNAVAILABLE|\b503\b/i.test(message || "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callGeminiImage(parts, imageConfig, attempt = 1) {
  try {
    return await callGeminiImageOnce(parts, imageConfig);
  } catch (err) {
    if (attempt < 3 && isGeminiOverloadError(err.message)) {
      const delay = attempt * 5000;
      console.log(`Gemini overloaded (attempt ${attempt}/3) — retrying in ${delay}ms`);
      await sleep(delay);
      return callGeminiImage(parts, imageConfig, attempt + 1);
    }
    throw err;
  }
}

// Nano Banana Pro (gemini-3-pro-image). `parts` follows Gemini's generateContent
// content-part format: [{ text }] and/or [{ inlineData: { mimeType, data (base64) } }]
// for feeding a reference image back in. `imageConfig` is { aspectRatio, imageSize }
// — imageSize "1K"/"2K"/"4K", default "1K" if omitted. No free tier; billing must be
// enabled on the Google Cloud project behind GEMINI_API_KEY.
function callGeminiImageOnce(parts, imageConfig) {
  const payload = JSON.stringify({
    contents: [{ parts }],
    generationConfig: imageConfig ? { imageConfig } : undefined,
  });

  // Logged so a PROHIBITED_CONTENT (or any other) rejection can actually be
  // diagnosed after the fact — the response alone doesn't say what in the
  // prompt triggered it, and this was previously never captured anywhere.
  const textPreview = parts.filter(p => p.text).map(p => p.text).join(' ').slice(0, 600);
  const hasReferenceImage = parts.some(p => p.inlineData?.data);
  console.log(`Gemini image request (${imageConfig?.aspectRatio || '?'}, ${imageConfig?.imageSize || '?'}, refImage=${hasReferenceImage}): ${textPreview}`);

  return new Promise((resolve, reject) => {
    const options = {
      hostname: "generativelanguage.googleapis.com",
      port: 443,
      path: "/v1beta/models/gemini-3-pro-image:generateContent",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "x-goog-api-key": process.env.GEMINI_API_KEY,
      },
      timeout: 120000,
    };

    const req = https.request(options, (res) => {
      // Buffer chunks instead of string-concatenating them (body += chunk):
      // a single generated image's base64 data can run several MB, and
      // repeated string concatenation does an O(n) copy on every chunk —
      // needless overhead a single Buffer.concat at the end avoids. See
      // checkBatchJob below for the same pattern on a much bigger payload,
      // where that overhead became an actual crash.
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        try {
          const data = JSON.parse(body);
          if (data.error) return reject(new Error(data.error.message));

          const responseParts = data.candidates?.[0]?.content?.parts || [];
          const imagePart = responseParts.find((p) => p.inlineData?.data);
          if (!imagePart) {
            return reject(new Error("No image in Gemini response: " + JSON.stringify(data).slice(0, 300)));
          }

          resolve({
            bytes: Buffer.from(imagePart.inlineData.data, "base64"),
            mimeType: imagePart.inlineData.mimeType || "image/png",
          });
        } catch (e) {
          reject(new Error("Gemini parse error: " + body.slice(0, 300)));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Gemini timeout")));
    req.write(payload);
    req.end();
  });
}

// Gemini's safety classifier can block a specific scene description
// (finishReason: PROHIBITED_CONTENT) even when the story itself is entirely
// appropriate for children — a dynamic action phrase is sometimes enough to
// trip it. Without a retry, that chapter silently ships with no illustration
// at all. Retrying once with a generic, unmistakably safe scene (same
// character/setting, no specific action) recovers an image instead.
async function callGeminiImageWithSafeRetry(referenceBytes, scenePrompt, fallbackScenePrompt, imageConfig, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes) {
  try {
    return await callGeminiImage(buildCharacterParts(referenceBytes, scenePrompt, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes), imageConfig);
  } catch (err) {
    if (!err.message.includes("PROHIBITED_CONTENT")) throw err;
    console.log(`Scene blocked by Gemini safety filter (PROHIBITED_CONTENT) — retrying with a generic fallback scene`);
    return await callGeminiImage(buildCharacterParts(referenceBytes, fallbackScenePrompt, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes), imageConfig);
  }
}

// Shared by the real-time path above and the batch path below — same reference-
// image-conditioning parts either way, just a different transport underneath.
// companionBytes is optional — only present when the story has a companion
// (pet/creature/sibling) AND its own reference image generated successfully
// (see getOrCreateCompanionReference). inventedCompanionBytes is the same idea
// for a SEPARATE creature the story invents on its own (the STORY DEVICE
// RULE's "animal or creature companion" option — see isCreatureDevice in
// pickStoryVarietyLines) — a story can have both at once (an established pet
// AND an invented magical creature), so this isn't an either/or with
// companionBytes. Without a reference image, Gemini has no visual memory of
// either one across separate calls and reinvents its specific appearance
// each time, even when told in text to keep it consistent — confirmed on two
// separate real orders, once where an established "unicorn" companion came
// out a different-looking creature in almost every scene, and again where a
// story-invented unicorn (not the established companion, which was a cat)
// did the same thing.
function buildCharacterParts(referenceBytes, scene, companionBytes, inventedCompanionBytes, namedPeopleRefs, roomBytes) {
  const parts = [
    { inlineData: { mimeType: "image/png", data: referenceBytes.toString("base64") } },
  ];
  // isScaleReference flags inventedCompanionBytes specifically — its reference
  // sheet shows the main character standing beside the creature (see
  // getOrCreateCompanionReference), so the instruction for that slot has to
  // explain that incidental figure rather than let Gemini treat it as a
  // second likeness to draw from or a cue to add a second main character.
  // namedPeopleRefs (see parseIllustrationPeople/getOrCreateCompanionReference,
  // kind='person') adds one more reference per named secondary human (family
  // or friend) who has an explicit physical description — same reasoning as
  // the companion/creature references: without one, Gemini has no visual
  // memory of that specific person across separate scene calls and drifts,
  // even with their description repeated in text every time. roomBytes (see
  // getOrCreateRoomReference) is the same idea applied to a recurring SETTING
  // instead of a character — only passed in when this exact scene's location
  // (by its code-enforced imageSettings string, see buildScene) recurs
  // elsewhere in the book, confirmed on a real order to otherwise render as a
  // visibly different room (bed frame, wall color, layout) every time, with
  // no visual memory across the separate, stateless generation calls that
  // text repetition alone can't fix.
  const companions = [
    companionBytes && { bytes: companionBytes, isScaleReference: false },
    inventedCompanionBytes && { bytes: inventedCompanionBytes, isScaleReference: true },
    ...(namedPeopleRefs || []).map((p) => ({ bytes: p.bytes, isPerson: true, name: p.name })),
    roomBytes && { bytes: roomBytes, isRoom: true },
  ].filter(Boolean);
  if (companions.length > 0) {
    companions.forEach((c) => {
      parts.push({ inlineData: { mimeType: "image/png", data: c.bytes.toString("base64") } });
    });
    const ordinals = ['SECOND', 'THIRD', 'FOURTH', 'FIFTH', 'SIXTH', 'SEVENTH', 'EIGHTH', 'NINTH'];
    const companionLines = companions.map((c, i) =>
      c.isScaleReference
        ? `The ${ordinals[i]} reference image shows the main character standing beside the SAME companion creature, included ONLY to establish that creature's correct size relative to the character — keep the creature's species, coloring, markings, and its scale relative to the character identical to how it appears there, never larger or smaller. Do NOT use this image for the main character's own likeness (use the FIRST reference image for that) and do not draw a second copy of the main character in the new scene.`
        : c.isPerson
        ? `The ${ordinals[i]} reference image shows ${c.name} standing beside the main character, included so ${c.name}'s correct age/size relative to the main character is clear — whenever ${c.name} appears in the new scene, keep their hair, eyes, face, outfit, and their apparent age/body proportions (including their size relative to the main character) identical to how ${c.name} (not the main character) appears there. Do NOT use this image for the main character's own likeness (use the FIRST reference image for that) and do not draw a second copy of the main character in the new scene.`
        : c.isRoom
        ? `The ${ordinals[i]} reference image shows this scene's room/setting, empty and with no characters in it, included ONLY to fix what this exact location looks like — keep its layout, wall color, furniture, and fixtures identical to that reference, regardless of who appears in the new scene or what they're doing there. Do NOT use this image for any character's likeness and do not draw it as an inset or copy — only redraw the same space with the new scene's characters and action in it.`
        : `The ${ordinals[i]} reference image shows the SAME companion creature/animal — keep its species, coloring, size, and markings identical to that reference, never substituting a different kind of creature or animal.`
    ).join(' ');
    // Age/body-proportion drift confirmed on a real order: with only hair,
    // eyes, face, and outfit called out, the main character's own apparent
    // age crept older specifically in busier scenes with several other
    // reference images in play — nothing here was explicitly protecting how
    // old/small she should look, only her likeness details.
    parts.push({ text: `The FIRST reference image shows the SAME main character — keep their hair, eyes, face, outfit, and apparent age/body proportions identical, exactly as young as they appear there, even when other people are also in the scene. ${companionLines} New scene: ${scene} Output ONLY this new illustrated scene, drawn fresh in the story's art style — never any reference image itself, a crop or copy of it, or any inset, thumbnail, frame, or side-by-side panel containing any of them. All reference images are for likeness guidance only and must not appear anywhere in the output image.` });
  } else {
    parts.push({ text: `This is the SAME character shown in the reference image — keep hair, eyes, face, outfit, and apparent age/body proportions identical. New scene: ${scene} Output ONLY this new illustrated scene, drawn fresh in the story's art style — never the reference photo itself, a crop or copy of it, or any inset, thumbnail, frame, or side-by-side panel containing it. The reference image is for your likeness guidance only and must not appear anywhere in the output image.` });
  }
  return parts;
}

// ════════════════════════════════════════════
// ILLUSTRATION AGE/SIZE VERIFICATION
// ════════════════════════════════════════════
//
// Confirmed on a real order: a named secondary character (5 years old per
// intake, described only as "shorter than" the main character) rendered at
// roughly two-thirds the main character's height in a scene — a toddler-vs-
// 5-year-old mismatch, not "a bit shorter." A broad "review this book for
// continuity issues" pass by two general-purpose AI assistants both missed
// it, and even a deliberate side-by-side look at that one image read as
// "looks fine" until actual pixel height ratios were measured by hand. A
// holistic "does this look consistent" question isn't reliable enough on its
// own — verifyIllustrationScale below forces an explicit numeric estimate
// instead, the same way measuring (not eyeballing) is what actually caught
// the real error.

// Which of a story's named-person references are actually relevant to THIS
// scene — characterPolicy's prompt text lists every described person's
// appearance regardless of whether they appear in a given scene, so matching
// against the full scenePrompt would flag every person on every page.
// promptText (the raw, scene-specific description from the outline, before
// characterPolicy/companionPolicy/setting are appended — see buildScene and
// the non-batch path below) only mentions someone when they're actually part
// of this moment.
function detectPeopleInScene(promptText, namedPeopleRefs) {
  if (!promptText || !namedPeopleRefs || namedPeopleRefs.length === 0) return [];
  return namedPeopleRefs.filter((p) => {
    const escaped = p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(promptText);
  });
}

// Same Anthropic Messages API as callClaude, but with image content blocks
// for visual verification. Reference images and generated illustrations are
// already PNG Buffers everywhere else in this file.
function callClaudeVision(imageBuffers, promptText, maxTokens = 500) {
  const content = [
    ...imageBuffers.map((buf) => ({
      type: "image",
      source: { type: "base64", media_type: "image/png", data: buf.toString("base64") },
    })),
    { type: "text", text: promptText },
  ];
  const payload = JSON.stringify({
    model: "claude-sonnet-4-6",
    max_tokens: maxTokens,
    messages: [{ role: "user", content }],
  });

  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.anthropic.com",
      port: 443,
      path: "/v1/messages",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      timeout: 120000,
    };

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        try {
          const data = JSON.parse(body);
          if (data.error) return reject(new Error(data.error.message));
          resolve(data.content[0].text.trim());
        } catch (e) {
          reject(new Error("Claude vision parse error: " + body.slice(0, 300)));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Claude vision timeout")));
    req.write(payload);
    req.end();
  });
}

// Checks one freshly generated scene image against the main character's own
// reference portrait (age) and, for any named person who actually appears in
// this scene, their own reference (relative size/age to the main character —
// see getOrCreateCompanionReference's isPerson branch, which generates that
// reference standing beside the main character specifically to fix this
// relationship). Asks for an explicit height-ratio estimate rather than a
// yes/no "does this look right" — see the module comment above for why.
async function verifyIllustrationScale(imageBytes, referenceBytes, peopleInScene) {
  const images = [referenceBytes, ...peopleInScene.map((p) => p.bytes), imageBytes];
  const lastIdx = images.length;
  const peopleList = peopleInScene
    .map((p, i) => `- ${p.name}: reference image ${i + 2} (shows ${p.name} standing beside the main character, fixing ${p.name}'s correct height/age relative to her)`)
    .join('\n');

  const prompt = `You are checking a children's book illustration for a character AGE/SIZE consistency error — not general art quality or anything else.

Image 1 is a reference portrait of this story's main character alone, showing her correct age and body proportions.
${peopleInScene.length ? `${peopleList}\n` : ''}Image ${lastIdx} is a brand-new story scene that should show the main character${peopleInScene.length ? `, and may also show: ${peopleInScene.map((p) => p.name).join(', ')}` : ''}.

Check image ${lastIdx} against the reference(s):

1. MAIN CHARACTER AGE — does the main character's face shape, cheek roundness, and eye-to-face proportions in image ${lastIdx} match how young she looks in image 1? Note specifically if she looks noticeably OLDER (longer/narrower face, more adult proportions) there than in image 1.
${peopleInScene.length ? `2. RELATIVE SIZE — for anyone listed above who actually appears in image ${lastIdx} alongside the main character, estimate their standing height there as a fraction of the main character's height (e.g. "Polly: about 0.7x Julianna's height"), based on head-to-foot extent, accounting for any genuine difference in how far back they're standing from the camera. Compare that fraction to how they appear relative to her in their own reference image. Flag anything more than roughly 15-20% off from their reference relationship.` : ''}

Respond with ONLY compact JSON, no other text: {"ok": true or false, "issues": "<empty string if ok, otherwise one short sentence per problem found, naming the character and the specific mismatch>"}`;

  let raw;
  try {
    raw = await callClaudeVision(images, prompt, 400);
  } catch (e) {
    console.error(`Illustration verification call failed, shipping image unverified: ${e.message}`);
    return { ok: true, issues: "" };
  }
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(match ? match[0] : raw);
    return { ok: parsed.ok !== false, issues: parsed.issues || "" };
  } catch (e) {
    console.error(`Illustration verification returned unparseable response, shipping image unverified: ${raw.slice(0, 200)}`);
    return { ok: true, issues: "" };
  }
}

// Shared by every image-generation call site (cover, batch results, batch
// fallback, non-batch path): runs verifyIllustrationScale on a freshly
// generated image and, on a flagged mismatch, regenerates with the
// verifier's own issue text appended to the scene prompt as a corrective
// instruction — up to MAX_VERIFY_RETRIES times. If it's still flagged after
// that, ships the last attempt as-is rather than blocking the order, and
// records it via flagIllustrationForReview so send-approval-request's email
// can point the human reviewer at just that one image.
const MAX_VERIFY_RETRIES = 2;

async function verifyAndRetry(initialBytes, regenerate, referenceBytes, peopleInScene, storyId, key) {
  let bytes = initialBytes;
  for (let attempt = 0; attempt <= MAX_VERIFY_RETRIES; attempt++) {
    const check = await verifyIllustrationScale(bytes, referenceBytes, peopleInScene);
    await logImageCost(storyId, "visionChecks");
    if (check.ok) return bytes;
    if (attempt === MAX_VERIFY_RETRIES) {
      console.error(`Image ${key} still failed scale/age verification after ${MAX_VERIFY_RETRIES} retries, shipping as-is and flagging for review: ${check.issues}`);
      await flagIllustrationForReview(storyId, key, check.issues);
      return bytes;
    }
    console.log(`Image ${key} failed scale/age verification (attempt ${attempt + 1}/${MAX_VERIFY_RETRIES}): ${check.issues} — regenerating`);
    bytes = await regenerate(check.issues);
    await logImageCost(storyId, "verifyRetries");
  }
  return bytes;
}

// ════════════════════════════════════════════
// GEMINI BATCH MODE (interior illustrations only — see USE_BATCH_ILLUSTRATIONS)
// ════════════════════════════════════════════
//
// Confirmed against a real completed batch job (not guessed from docs, which
// disagree with each other and with a live bug report of batch image jobs
// losing results): state values are BATCH_STATE_* (PENDING → RUNNING →
// SUCCEEDED/FAILED/CANCELLED/EXPIRED), results live at
// response.inlinedResponses.inlinedResponses[], each entry carries back the
// exact metadata.key it was submitted with (reliable for matching a result to
// its chapter/image key), and the image itself is at the same
// candidates[0].content.parts[].inlineData shape the real-time endpoint uses.
// A real 2-image test job completed in ~1.5 minutes — nowhere near Gemini's
// 24h worst-case SLA.

// Bundles every interior image for one book into a SINGLE batch job (not one
// job per image) — Gemini's batch API supports multiple requests per job, each
// tagged with its own metadata.key, so this is both fewer HTTP calls and a
// single job to poll instead of up to 15.
function submitBatchImageJob(items) {
  const requests = items.map((item) => ({
    request: {
      contents: [{ parts: item.parts }],
      generationConfig: item.imageConfig ? { imageConfig: item.imageConfig } : undefined,
    },
    metadata: { key: item.key },
  }));
  const payload = JSON.stringify({
    batch: {
      display_name: `illustrations-${Date.now()}`,
      input_config: { requests: { requests } },
    },
  });

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "generativelanguage.googleapis.com",
        path: `/v1beta/models/gemini-3-pro-image:batchGenerateContent?key=${process.env.GEMINI_API_KEY}`,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
        timeout: 60000,
      },
      (res) => {
        // Response is just job metadata (name/state), no image data — small
        // either way, but kept consistent with checkBatchJob's buffering below.
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          try {
            const data = JSON.parse(body);
            if (data.error) return reject(new Error(data.error.message));
            if (!data.name) return reject(new Error("Batch submission returned no job name: " + body.slice(0, 300)));
            resolve(data.name);
          } catch (e) {
            reject(new Error("Batch submit parse error: " + body.slice(0, 300)));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Batch submit timeout")));
    req.write(payload);
    req.end();
  });
}

// Returns the raw job resource (includes full results once terminal) — caller
// is responsible for not returning this directly from a step.run once results
// are present, since the base64 image data for a whole book's worth of images
// is large enough to be worth keeping out of Inngest's step-memoization state.
function checkBatchJob(jobName) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "generativelanguage.googleapis.com",
        path: `/v1beta/${jobName}?key=${process.env.GEMINI_API_KEY}`,
        method: "GET",
        // 30s was validated against a 2-image test job only. A terminal
        // response for a book's worth of images (up to 87 at the age<=5
        // tier) embeds every image's base64 data directly in this same
        // status JSON — a much bigger response to transfer and buffer than
        // the still-running, metadata-only responses this mostly returns.
        // Matches the 120s this file already uses elsewhere for calls that
        // can return a large image payload (callGeminiImageOnce).
        timeout: 120000,
      },
      (res) => {
        // Buffer raw chunks and concat once instead of string-concatenating
        // on every "data" event (body += c). A terminal response embeds every
        // image's base64 data — in BOTH response.inlinedResponses and
        // metadata.output.inlinedResponses, per extractBatchResults' comment,
        // roughly doubling the payload — and for a 58-image order this grew
        // past V8's max string length via repeated += reallocation, which
        // threw synchronously inside this "data" handler. That throw wasn't
        // caught by any promise .catch() — it became an uncaught exception
        // that crashed the whole Node process, confirmed on a real order's
        // logs (RangeError: Invalid string length, exit status 129), bypassing
        // the poll-retry logic entirely since the terminal response is the
        // same size on every retry. Buffer.concat + a single toString() at
        // the end avoids the O(n) copy on every chunk and gets as close to
        // the engine's actual limit as possible instead of failing early.
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(new Error("Batch status parse error: " + body.slice(0, 300)));
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Batch status check timeout"));
    });
    req.end();
  });
}

// Maps each completed batch job's results back to the key (image/chapter) it
// was submitted for. Checks both response.inlinedResponses and
// metadata.output.inlinedResponses — a completed job carries the same results
// in both places; using either is fine, this just isn't picky about which.
function extractBatchResults(jobResponse) {
  const items =
    jobResponse?.response?.inlinedResponses?.inlinedResponses ||
    jobResponse?.metadata?.output?.inlinedResponses?.inlinedResponses ||
    [];
  const results = new Map();
  for (const item of items) {
    const key = item?.metadata?.key;
    if (!key) continue;
    const parts = item?.response?.candidates?.[0]?.content?.parts || [];
    const imagePart = parts.find((p) => p.inlineData?.data);
    if (imagePart) {
      results.set(key, {
        bytes: Buffer.from(imagePart.inlineData.data, "base64"),
        mimeType: imagePart.inlineData.mimeType || "image/png",
      });
    } else {
      results.set(key, { error: `No image in batch result for key ${key}` });
    }
  }
  return results;
}

// All the per-story prompt text (style, character/companion policy, reference
// prompt) needed to generate any image in the book — identical whether the
// actual generation happens real-time or via batch, so both paths share this
// instead of duplicating ~60 lines of prompt construction.
// Programmatic backstop for the imagePrompts rule in generateOutline (which
// tells the model never to imply a second body in frame) — LLM instruction
// following isn't perfect, and characterPolicy below is advisory text Gemini
// doesn't always honor either. Confirmed real failure: an imagePrompt that
// slipped past both and described a high-five produced an image of two
// near-identical children, since the only reference image available is
// ${name}'s own, so an unplanned second figure just gets drawn as a copy of
// it. Catches the clearest two-body-contact phrasing; not exhaustive, but a
// deterministic net under the two instruction-based safeguards.
const TWO_PERSON_CONTACT_RE = /high[\s-]?fiv|\bhug(?:s|ged|ging)?\b|\bembrac|holding hands|\barm[\s-]in[\s-]arm\b|\bhandshake\b|shook hands|shoulder to shoulder|piggyback/i;

// Named people with a physical description (see parseIllustrationPeople) now
// get their own cached reference image, so a two-person-contact moment that
// names one of them is actually safe to send to Gemini as-is — the ORIGINAL
// bug TWO_PERSON_CONTACT_RE exists to catch was an UNDESCRIBED implied
// second person defaulting to a duplicate of the main character, which can't
// happen for someone who has their own reference image. Only swap to the
// safe solo fallback when the flagged phrasing doesn't also name one of the
// story's described people.
function getSafeScenePromptText(rawPromptText, name, describedNames) {
  if (!TWO_PERSON_CONTACT_RE.test(rawPromptText)) return rawPromptText;
  const mentionsDescribedPerson = (describedNames || []).some((n) => rawPromptText.toLowerCase().includes(n.toLowerCase()));
  if (mentionsDescribedPerson) return rawPromptText;
  return `${name} smiling warmly, caught in a quiet, happy moment alone`;
}

function buildIllustrationPromptContext(childData, freshOutline, tier) {
  const { name, age, ethnicity, hair, hairLength, hairStyle, eye, city, region, genre, genreStyle, friend, customDetails } = childData;
  const charDesc = buildCharDesc(ethnicity, hair, hairLength, hairStyle, eye, age);
  // See getSafeScenePromptText — a two-person-contact moment naming one of
  // these is safe to keep as-is, since each has their own reference image.
  const describedNames = parseIllustrationPeople(customDetails).map((p) => p.name);

  const illustrationDetails = extractIllustrationDetails(customDetails);
  const characterPolicy = `\n\nIMPORTANT — depicting people: Only ${name} should be drawn as a specific, identifiable individual with a consistent face and appearance. Any other named real person — parents, siblings, friends, classmates, a teacher, etc. — must be left OUT of the illustration entirely unless a physical description for them is explicitly given below. This overrides the scene description above: if that scene mentions, implies, or is about another person (friends celebrating with ${name}, a teacher listening to ${name}, classmates nearby, a group, etc.) and no physical description for them is given below, do NOT draw that person at all — not as a named figure, not as a generic faceless or turned-away figure, not as a blurred or out-of-focus shape in the background. Re-frame the shot to show only ${name} — their own action, reaction, or expression — and the setting, as if everyone else had been cropped out of frame, since any invented depiction risks looking nothing like the real person.${illustrationDetails ? `\n\nPhysical descriptions to match exactly for these people if they appear in the scene:\n${illustrationDetails}` : ''}`;
  const inventedCreatureDesc = freshOutline[0]?.inventedCreatureCompanion;
  const companionPolicy = (friend && friend !== 'none'
    ? `\n\nCOMPANION RULE: ${name}'s established companion(s) — ${friend} — must be drawn to match exactly what's already established (species, breed, coloring, etc.) whenever they appear in a scene. Never substitute a different kind of animal or a different person than what's specified — for example, never draw a dog if the companion is a cat.`
    : '') + (inventedCreatureDesc
    ? `\n\nINVENTED CREATURE RULE: This story also has a separate magical creature invented for this story (not ${name}'s established companion, if any) — ${inventedCreatureDesc} — which must be drawn to match exactly this description (species/type, size, coloring, markings) every time it appears, never redesigned or substituted for a different creature.`
    : '');

  const genreVisual = {
    'Magic & Wizards': 'cozy cottage magic, glowing spell effects, warm candlelight',
    'Enchanted Forest': 'lush woodland, soft dappled light, fairy tale flora',
    'Friendly Dragons': 'bright colorful dragon, friendly fantasy world',
    'Animal Kingdom': 'beatrix potter style, cozy anthropomorphic animals',
    'Cozy Magic': 'studio ghibli inspired, warm town setting, everyday magic',
    'Unicorns & Magic': 'rainbow meadows, sparkle and shimmer, magical creatures',
    'Wizard Academy': 'magical boarding school, gothic architecture, warm torch light',
    'Dragon Rider': 'epic mountain vistas, dragon in flight, sweeping skies',
    'Enchanted Quest': 'classic fantasy landscape, portal worlds, magical kingdoms',
    'Superhero Origin': 'dynamic comic book style, action poses, bright colors',
    'Mystery & Magic': 'atmospheric fog, mysterious glowing clues, enchanted detective',
    'Space & Stars': 'nebula backgrounds, alien worlds, bioluminescent colors',
    'Underwater Kingdom': 'bioluminescent ocean, coral castles, flowing water light',
    'Epic Fantasy': 'sweeping epic landscape, dramatic lighting, ancient world',
    'Dark Magic': 'moody atmospheric, forbidden library, mysterious shadows',
    'Sci-Fi Adventure': 'futuristic world, neon lights, sleek technology',
    'Superhero Chronicles': 'cinematic comic style, dramatic skies, hero silhouette',
    'Dragon & Sword': 'high fantasy, ancient ruins, epic dragon scale detail',
    'Time & Portals': 'swirling portals, multiple time periods, glowing edges',
  }[genre] || genreStyle || 'whimsical fantasy illustration, warm colors';

  const baseStyle = getIllustrationBaseStyle(age);
  const styleGuide = parseInt(age) <= 5
    ? `${baseStyle} Softer and gentler energy for a younger reader. ${genreVisual}`
    : parseInt(age) <= 9
    ? `${baseStyle} Bright, dynamic, colorful energy. ${genreVisual}`
    : `${baseStyle} Detailed, dramatic, cinematic energy. ${genreVisual}`;

  // characterPolicy and Setting are scene-only concerns — they govern how to
  // handle OTHER people and a location in a scene. The reference sheet is a
  // solo portrait with no scene and no one else in frame (see referenceSuffix
  // in getOrCreateCharacterReference), so neither belongs here: they were
  // dead weight at best, and characterPolicy's "identifiable individual" /
  // "real person" language next to a named child's physical description is
  // exactly the kind of phrasing that tripped Gemini's safety filter on a
  // real order. Primary and fallback are now the same simplified shape.
  const referencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;
  const fallbackReferencePrompt = `${getReferenceSheetStyle(age)} The main character is ${charDesc}.`;

  // Settings that recur across 2+ images anywhere in the book — see
  // getOrCreateRoomReference for why only these get a persisted room
  // reference. Computed once per story rather than per image.
  const settingCounts = new Map();
  freshOutline.forEach((chap) => {
    (chap?.imageSettings || []).forEach((s) => {
      if (!s) return;
      settingCounts.set(s, (settingCounts.get(s) || 0) + 1);
    });
  });
  const recurringSettings = new Set(
    [...settingCounts.entries()].filter(([, n]) => n >= 2).map(([s]) => s)
  );

  return {
    referencePrompt,
    fallbackReferencePrompt,
    buildScene(key) {
      const [ciStr, subStr] = key.split('-');
      const ci = Number(ciStr);
      const sub = Number(subStr);
      const chap = freshOutline[ci];
      const rawPromptText = getChapterImagePrompt(chap, sub, `${name} on an adventure in ${city}`);
      // If the imagePrompts rule slipped and this moment implies a second,
      // UNDESCRIBED body in frame, don't send that text to Gemini at all —
      // swap in a safe solo description instead (see getSafeScenePromptText).
      const promptText = getSafeScenePromptText(rawPromptText, name, describedNames);
      // Deterministic setting injection — don't rely on imagePrompts' own
      // prose to stay consistent across images of one continuous scene
      // (confirmed unreliable on a real order: free text alone kept
      // drifting from a snowy field to a flowery meadow mid-scene). The
      // outline is asked to repeat the EXACT SAME imageSettings string for
      // such images, so appending it here verbatim gives every image in
      // that scene an identical, code-enforced anchor instead of hoping
      // two separate prose descriptions happen to agree.
      const imageSetting = getChapterImageSetting(chap, sub);
      const settingLine = (imageSetting ? `Setting: ${city}, ${region} — specifically: ${imageSetting}.` : `Setting: ${city}, ${region}.`) + getBookSeasonLine(freshOutline);
      const clothingOverride = getBedSceneClothingOverride(promptText, imageSetting);
      const isCover = key === '0-0';
      const scenePrompt = `${styleGuide}. Scene: ${promptText} The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${isCover ? getCoverMoodPolicy() : ''}${clothingOverride}`;
      const fallbackScenePrompt = `${styleGuide}. Scene: ${name} in a quiet, joyful moment during their adventure. The main character is ${charDesc}. ${settingLine} No text or letters in the image.${characterPolicy}${companionPolicy}${isCover ? getCoverMoodPolicy() : ''}${clothingOverride}`;
      // promptText (scene-only, before characterPolicy's full cast-list text
      // is appended) is returned so callers can detect which named people
      // actually appear in THIS scene — see detectPeopleInScene. imageSetting
      // and isRecurringSetting let callers fetch/attach a room reference
      // (see getOrCreateRoomReference) only for a setting that actually
      // recurs elsewhere in the book.
      const isRecurringSetting = !!imageSetting && recurringSettings.has(imageSetting);
      return { scenePrompt, fallbackScenePrompt, isCover, promptText, imageSetting, isRecurringSetting };
    },
  };
}

// One private reference image per story, anchoring character consistency across
// every customer-facing illustration (cover + interior scenes) and across the
// preview→upgrade boundary. Never shown to the customer — no scene, no other
// characters, no text or labels — so the cover no longer has to double as a
// reference sheet and risk Gemini fusing both into one composite image.
async function getOrCreateCharacterReference(storyId, prompt, fallbackPrompt) {
  const existingUrl = await redisRequest("GET", [`charref:${storyId}`]);
  if (existingUrl) {
    try {
      return await fetchImageBytes(existingUrl);
    } catch (e) {
      console.error(`Failed to fetch existing character reference, regenerating: ${e.message}`);
    }
  }
  // Avoid the phrase "real person" here — even as a negation ("NOT a real
  // person's headshot"), it sat next to a named child's detailed physical
  // description (ethnicity, hair, eyes, age) in BOTH the primary and the
  // fallback attempt on a real order, and both got PROHIBITED_CONTENT.
  // Gemini's safety classifier reacts to that phrase's co-occurrence with a
  // minor's description regardless of the surrounding negation — the same
  // false-positive pattern as the earlier weapon/attack-language incident.
  const referenceSuffix = `\n\nCharacter reference sheet, rendered as a stylized cartoon illustration in the exact art style described above — not a photograph or realistic render. Full body, front-facing, neutral pose, clear view of face and outfit, plain neutral background. No scene, no other characters, no text or labels in the image.`;
  // "1K" here, not "2K" — this image is never shown to the customer, only
  // fed back into Gemini as a likeness guide, and it gets re-embedded as
  // base64 in every later scene/batch call for this story. At "2K" that
  // duplication (especially once several named-person references are added
  // on top — see getOrCreateCompanionReference) built a request large enough
  // to crash the function outright on a real order. "1K" is plenty of detail
  // for likeness guidance and cuts that duplicated payload substantially.
  const REFERENCE_IMAGE_CONFIG = { aspectRatio: "3:4", imageSize: "1K" };
  let gen;
  try {
    gen = await callGeminiImage(
      // "Character reference sheet" alone pulls toward real-world photographic
      // conventions (a studio headshot) even with the art-style description
      // earlier in the prompt — confirmed on a real generation that came out
      // photo-realistic instead of in the story's cartoon style, which then
      // made Gemini treat it as a literal photo to preserve rather than loose
      // stylistic guidance in later scenes (see buildCharacterParts). Restating
      // the style requirement right next to "reference sheet," and explicitly
      // ruling out photorealism, is the fix.
      [{ text: `${prompt}${referenceSuffix}` }],
      REFERENCE_IMAGE_CONFIG
    );
  } catch (err) {
    // Every OTHER image call site in this file (cover, interior, batch) already
    // retries once with a simplified prompt on a Gemini safety-filter block —
    // this was the one call site without that safety net, and a reference-sheet
    // generation failing kills the entire order outright, since every other
    // image depends on this one existing first. Confirmed on a real order: this
    // exact call threw PROHIBITED_CONTENT with no fallback and took the whole
    // run down. If no fallbackPrompt was given, this still throws — same as
    // before — rather than silently using a wrong-looking character.
    if (!err.message.includes("PROHIBITED_CONTENT") || !fallbackPrompt) throw err;
    console.log(`Character reference blocked by Gemini safety filter (PROHIBITED_CONTENT) for ${storyId} — retrying with a simplified fallback description`);
    gen = await callGeminiImage(
      [{ text: `${fallbackPrompt}${referenceSuffix}` }],
      REFERENCE_IMAGE_CONFIG
    );
  }
  const blob = await put(`illustrations/${storyId}/reference.png`, gen.bytes, {
    access: 'public',
    contentType: 'image/png'
  });
  await redisRequest("SET", [`charref:${storyId}`, blob.url, "EX", STORY_DATA_TTL]);
  console.log(`Character reference created for ${storyId}: ${blob.url}`);
  await logImageCost(storyId, "reference1K");
  return gen.bytes;
}

// One private reference image per story for the child's companion (pet/
// creature/sibling), same pattern and same reason as the main character's
// reference above — without it, Gemini has no visual memory across separate
// image-generation calls and reinvents the companion's specific appearance
// every time, even when told in text to keep it consistent. Confirmed on a
// real order: a "unicorn" companion came out as a glowing dragon-like
// creature in one scene and a pastel rainbow unicorn in another — both
// loosely "a unicorn," nothing actually pinning down which one. Unlike the
// main character reference, this never throws — a companion reference
// failing just falls back to the old text-only companionPolicy for that one
// story (what every story did before this existed), rather than taking the
// whole order down over a secondary character's consistency.
// kind distinguishes the intake-established companion ('companion', the
// default — childData.friend, e.g. "Oscar, a tuxedo cat") from a SEPARATE
// creature a story invents on its own via the STORY DEVICE RULE
// (kind='inventedCreature', description from outline[0].inventedCreatureCompanion
// — see isCreatureDevice in pickStoryVarietyLines). A story can have both at
// once; each gets its own Redis key and blob path so generating one never
// overwrites the other.
// mainCharacterReferenceBytes (inventedCreature only): when supplied, the
// reference sheet shows the main character standing beside the creature
// instead of the creature alone, so scale is established visually rather
// than only asserted in text. Confirmed necessary on a real order: a
// text-only size claim ("no taller than a housecat") kept losing to
// Gemini's own instincts for a climactic scene — the creature grew from
// dog-sized to full-horse-sized by the story's end despite the size being
// restated in the prompt every single time. Not applied to the registered
// companion, which hasn't shown this failure and doesn't usually carry an
// unusual explicit size claim the way an invented creature's description does.
async function getOrCreateCompanionReference(storyId, description, kind = 'companion', mainCharacterReferenceBytes, personName) {
  if (!description || description === 'none') return null;
  const isInvented = kind === 'inventedCreature';
  // 'person' covers any named secondary human (family or friend) with an
  // explicit physical description from the intake's illustration-details
  // cards (see parseIllustrationPeople) — keyed by name since a story can
  // have several (Dad, a sibling, two friends, etc.), unlike the single
  // shared companion/creature keys below.
  const isPerson = kind === 'person';
  const personSlug = isPerson ? personName.toLowerCase().replace(/[^a-z0-9]+/g, '-') : '';
  const redisKey = isPerson ? `personref:${storyId}:${personSlug}` : isInvented ? `inventedcreatureref:${storyId}` : `companionref:${storyId}`;
  const blobName = isPerson ? `person-reference-${personSlug}.png` : isInvented ? 'invented-creature-reference.png' : 'companion-reference.png';
  const label = isPerson ? personName : isInvented ? 'invented creature' : 'companion';

  const existingUrl = await redisRequest("GET", [redisKey]);
  if (existingUrl) {
    try {
      return await fetchImageBytes(existingUrl);
    } catch (e) {
      console.error(`Failed to fetch existing ${label} reference, regenerating: ${e.message}`);
    }
  }
  try {
    const parts = (isInvented && mainCharacterReferenceBytes)
      ? [
          { inlineData: { mimeType: "image/png", data: mainCharacterReferenceBytes.toString("base64") } },
          { text: `The attached reference image shows the main character — keep their exact likeness (hair, eyes, face, outfit) identical. Draw a reference sheet showing that SAME character standing beside a NEW creature: ${description}. The creature's size must be clearly accurate relative to the character standing beside it — this image exists specifically to establish that relative scale, so do not draw the creature larger or more imposing than the description calls for just because it looks more striking. Pixar-style 3D glossy render, high production quality, warm and friendly, rendered as a stylized cartoon illustration — not a photograph or realistic render. Full body view of both, front-facing, plain neutral background, no additional scene, no action, no text or labels in the image.` },
        ]
      : (isPerson && mainCharacterReferenceBytes)
      ? [
          { inlineData: { mimeType: "image/png", data: mainCharacterReferenceBytes.toString("base64") } },
          { text: `The attached reference image shows this story's main character — do NOT copy her face, hair, or outfit onto the new person; she is shown only to establish correct relative scale. Draw a reference sheet showing a DIFFERENT, separate supporting character standing beside her: ${description}. Their apparent age, height, and body proportions relative to the main character must clearly and accurately reflect whatever is stated above (an explicit age, or a relative height like "shorter than her"/"the same height as her"/"taller than her") — this image exists specifically to establish that relative scale, so do not default to drawing them adult-sized, or mismatched in age, just because no other anchor was given. Pixar-style 3D glossy render, high production quality, warm and friendly, rendered as a stylized cartoon illustration — not a photograph or realistic render. Full body view of both, front-facing, plain neutral background, no additional scene, no action, no text or labels in the image.` },
        ]
      : isPerson
      ? [{ text: `Pixar-style 3D glossy render, high production quality, warm and friendly. A supporting character in this story: ${description}.\n\nCharacter reference sheet, rendered as a stylized cartoon illustration — not a photograph or realistic render. Full body, front-facing, neutral pose, clear view of face and outfit, plain neutral background. No scene, no other characters, no text or labels in the image.` }]
      : [{ text: `Pixar-style 3D glossy render, high production quality, warm and friendly. The ${isInvented ? 'creature' : 'companion'} is: ${description}.\n\n${isInvented ? 'Creature' : 'Companion'} reference sheet, rendered as a stylized cartoon illustration — not a photograph or realistic render. Full body, clear view, plain neutral background. No scene, no other characters, no text or labels in the image.` }];
    // "1K", not "2K" — same reasoning as REFERENCE_IMAGE_CONFIG above: this
    // is a likeness guide duplicated into every later call, never the
    // customer-facing output, and named-person references stacked onto this
    // at "2K" built a request large enough to crash the function outright.
    const gen = await callGeminiImage(parts, { aspectRatio: "3:4", imageSize: "1K" });
    const blob = await put(`illustrations/${storyId}/${blobName}`, gen.bytes, {
      access: 'public',
      contentType: 'image/png'
    });
    await redisRequest("SET", [redisKey, blob.url, "EX", STORY_DATA_TTL]);
    console.log(`${label} reference created for ${storyId}: ${blob.url}`);
    await logImageCost(storyId, "reference1K");
    return gen.bytes;
  } catch (e) {
    console.error(`${label} reference generation failed for ${storyId}, falling back to text-only ${label} policy: ${e.message}`);
    return null;
  }
}

function slugifySetting(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-+|-+$)/g, '').slice(0, 60);
}

// One reference image per RECURRING setting/room (bedroom, kitchen,
// classroom, etc.) — same pattern and same reason as the character/companion
// references above, applied to a place instead of a person. Confirmed on a
// real order: without this, a room reused across several chapters (the same
// bedroom, the same kitchen) rendered as several visibly different rooms —
// different bed frame, wall color, layout — each time, because every
// generation call is independent and stateless, and repeating the same text
// description (imageSettings, see buildIllustrationPromptContext) only
// guarantees the WORDS match, not that two separate renders from those words
// agree on specifics neither the words nor the model's own memory pin down.
// Only called for a setting that buildIllustrationPromptContext's
// recurringSettings has already determined appears 2+ times across the
// book — attaching a room reference to a one-off setting would just be an
// extra reference image for no consistency benefit, and this session's own
// age-drift investigation confirmed more reference images per call can make
// OTHER consistency (who's in the scene) measurably worse, not better.
// Keyed by a slug of the imageSettings string itself rather than a separate
// structured field — the outline prompt's SCENE CONTINUITY rule already
// requires that exact string to be reused verbatim for the same real-world
// location, so it doubles as a free, book-wide-unique setting key.
async function getOrCreateRoomReference(storyId, settingText) {
  if (!settingText) return null;
  const slug = slugifySetting(settingText);
  const redisKey = `roomref:${storyId}:${slug}`;
  const existingUrl = await redisRequest("GET", [redisKey]);
  if (existingUrl) {
    try {
      return await fetchImageBytes(existingUrl);
    } catch (e) {
      console.error(`Failed to fetch existing room reference (${slug}), regenerating: ${e.message}`);
    }
  }
  try {
    const parts = [{ text: `Pixar-style 3D glossy render, high production quality, warm and friendly, rendered as a stylized cartoon illustration — not a photograph or realistic render. An empty interior/setting reference showing only the space itself, no people, no characters, no animals: ${settingText}.\n\nSetting reference sheet. Wide, clear view of the space, plain even lighting, no text or labels in the image.` }];
    // "1K" — same reasoning as every other reference image in this file: never
    // customer-facing, only a likeness/layout guide re-embedded in every later
    // call that reuses this setting.
    const gen = await callGeminiImage(parts, { aspectRatio: "4:3", imageSize: "1K" });
    const blob = await put(`illustrations/${storyId}/room-reference-${slug}.png`, gen.bytes, {
      access: 'public',
      contentType: 'image/png'
    });
    await redisRequest("SET", [redisKey, blob.url, "EX", STORY_DATA_TTL]);
    console.log(`Room reference created for ${storyId} (${slug}): ${blob.url}`);
    await logImageCost(storyId, "room1K");
    return gen.bytes;
  } catch (e) {
    console.error(`Room reference generation failed for ${storyId} (${slug}), falling back to text-only setting: ${e.message}`);
    return null;
  }
}

// Re-derives the full set of reference-image bytes (main character, companion,
// invented creature, named people) for a story. Every one of these is already
// persisted to Blob storage with its URL cached in Redis by the time this is
// called from anywhere other than the very first "generate-cover" step, so
// each getOrCreate* call below just hits its cache fast-path (one cheap blob
// fetch) rather than regenerating anything. Exists so step.run closures that
// need these bytes can fetch them fresh instead of threading them through a
// prior step's return value — a step's return value is memoized into
// Inngest's function-run state and resent as part of the HTTP response on
// every subsequent step, and base64 for a cover's-worth of reference images
// (main character + companion + invented companion + up to several named
// people) is large enough on its own to blow past Vercel's response-body
// size limit. Confirmed on a real order once named-people references shipped.
async function loadAllReferenceBytes(storyId, childData, freshOutline, promptCtx) {
  const referenceBytes = await getOrCreateCharacterReference(storyId, promptCtx.referencePrompt, promptCtx.fallbackReferencePrompt);
  const companionBytes = await getOrCreateCompanionReference(storyId, childData.friend);
  const inventedCompanionBytes = await getOrCreateCompanionReference(storyId, freshOutline[0]?.inventedCreatureCompanion, 'inventedCreature', referenceBytes);
  const namedPeopleRefs = (await Promise.all(
    parseIllustrationPeople(childData.customDetails).map(async (p) => ({
      name: p.name,
      bytes: await getOrCreateCompanionReference(storyId, p.description, 'person', referenceBytes, p.name),
    }))
  )).filter((p) => p.bytes);
  return { referenceBytes, companionBytes, inventedCompanionBytes, namedPeopleRefs };
}

function fetchImageBytes(url) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: urlObj.pathname + urlObj.search,
      method: "GET",
      timeout: 60000
    };

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Image fetch timeout")));
    req.end();
  });
}

// customDetails is one big blob (story constraints, milestone answers, family/friend
// notes, "things to get right", etc.) meant for story-text generation. Image prompts
// only care about the "Illustration details — <section>: name, age, gender, look"
// lines the intake form's per-person appearance-note cards produce — pulling just
// those out means the model isn't hunting for one physical detail in a lot of
// unrelated text.
function extractIllustrationDetails(customDetails) {
  if (!customDetails) return '';
  return customDetails
    .split('\n')
    .filter(line => line.trim().startsWith('Illustration details'))
    .join('\n');
}

// Splits the "Illustration details — <section>: Name, age, gender, appearance;
// Name2, ..." lines (built by collectIllusData in the intake form) into
// individual {name, description} entries, one per named person who was given
// a description. Every one of these people currently shares the SAME failure
// mode the companion/creature had before their reference images existed —
// nothing gives Gemini a visual memory of them between calls, so each one
// drifts across pages even though characterPolicy's text description is
// repeated every time (confirmed on a real order: two named friends didn't
// reliably match their own prior appearance from page to page). This lets
// each one get its own cached reference image below instead.
function parseIllustrationPeople(customDetails) {
  const detailLines = extractIllustrationDetails(customDetails).split('\n').filter(Boolean);
  const people = [];
  for (const line of detailLines) {
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const afterColon = line.slice(colonIdx + 1);
    afterColon.split(';').forEach((entry) => {
      const trimmed = entry.trim();
      if (!trimmed) return;
      const name = trimmed.split(',')[0].trim();
      if (!name) return;
      people.push({ name, description: trimmed });
    });
  }
  return people;
}

// Face/pose direction for scene-generating image calls (cover, interior
// illustrations) — a real, age-accurate kid who always looks warm and
// heroic, never mean or smug, even mid-prank or mid-surprise. NOT used for
// the private reference sheet anymore — see getReferenceSheetStyle below for
// why.
function getIllustrationBaseStyle(age) {
  return `Heroic storybook character illustration, Pixar-style 3D glossy render, high production quality. Character is charismatic, confident, and adventurous — the hero of the frame, not a passive subject presented to the viewer. The child must look like an actual ${age}-year-old, with age-accurate proportions and facial maturity — not a toddler or preschooler, even in a soft/rounded illustration style. Face: large expressive eyes with a warm, delighted gaze and directional focus — avoid perfectly round, startled, or vacant eyes, and avoid narrowed or squinted eyes, which read as scheming or combative rather than joyful. Default to a visible, open, genuine smile with relaxed (not furrowed) eyebrows unless the specific scene explicitly calls for a different emotion like fear, sadness, or worry — confidence and determination should come through posture and action, not a narrowed-eye or smirking expression, which reads as mean or aggressive rather than heroic. If other characters share the scene, their expressions should feel emotionally consistent with the moment (everyone reads as delighted in a joyful scene) rather than one character looking hostile or aggressive while another looks frightened or overjoyed. COMPOSITION WITH PROPS: If the hero is holding, swinging, or using an object near another character (a toy, tool, weapon-shaped prop, etc.), never frame it as aimed, swung, or pointed AT that person — even in a clearly friendly scene, that framing reads as an attack rather than play. Instead show the object being raised triumphantly, held up to share, or used alongside the other character in a joint moment — the other character should read as a joyful participant or witness, never a target. Pose: dynamic and open — shoulders back, chest forward, caught mid-action or mid-discovery, strong recognizable silhouette. Composition: character-forward cinematic framing, child occupying a strong portion of the frame from a dynamic angle — never a centered, static portrait. Lighting: warm cinematic illumination with luminous rim light and dimensional contrast that makes the character feel important. Avoid: passive standing portraits, timid smiles, head tilted down, hands hanging awkwardly, generic cute-kid aesthetic, stiff centered compositions, smug or mean facial expressions, toddler-like proportions.`;
}

// Minimal style descriptor for the private character reference sheet only —
// confirmed as the likely cause of a real PROHIBITED_CONTENT block: the
// reference sheet used to reuse the full scene style guide above, which
// carries a whole COMPOSITION WITH PROPS section about weapon-shaped objects
// and "attack" framing that's meaningless for a static, front-facing sheet
// with no action and no other characters — and that weapon/attack language
// co-occurring with detailed age/body-accuracy language about a minor, in
// the same prompt, is a plausible false-positive trigger for an automated
// safety classifier regardless of actual intent. Also softened the
// age-accuracy phrasing itself: "age-accurate proportions and facial
// maturity" reads like exactly the pattern a child-safety classifier is
// trained to flag; "proportions appropriate for" says the same practical
// thing without it.
function getReferenceSheetStyle(age) {
  return `Pixar-style 3D glossy render, high production quality. Draw the character with proportions appropriate for a ${age}-year-old child — not the rounder, toddler-like proportions sometimes used for younger kids. Warm, friendly expression with a genuine smile.`;
}

// The cover is the one image a customer sees before buying, and its scene
// description often comes from a dramatic opening beat (storms, spells,
// chases) that pulls the render toward tense/threatening even though the
// base style rule above already asks for warmth — this override wins that
// fight by explicitly reframing "dramatic" as "awe-inspiring," never "dangerous."
function getCoverMoodPolicy() {
  return `\n\nCOVER-SPECIFIC MOOD OVERRIDE: This is the book's front cover — the single image a customer sees before buying, so it must always read as inviting, exciting, and warm, never tense or threatening, regardless of how dramatic the scene description sounds (storms, spells, chases, monsters, etc). The main character's expression must be wonder, determination, or delight — bright eyes, an open/genuine smile or awe-struck expression, relaxed or excitedly-raised eyebrows — never gritted teeth, a scowl, narrowed or angry eyes, or a battle-ready snarl, even when the scene involves danger or magic gone wrong. Any other character visible on the cover must look like an excited companion sharing the adventure, not someone reacting in fear or alarm — if the scene as written implies a character is frightened, soften that into wide-eyed wonder or excitement instead. Dramatic elements (storms, glowing magic, dark skies) should read as epic, awe-inspiring atmosphere, not as something actively threatening the characters in the foreground. CRITICAL NO-TYPOGRAPHY RULE: the book's actual title is composited on afterward as real, separate text — this illustration itself must be pure artwork with absolutely zero text of any kind. Do not invent a title, banner, sign, label, or any shape that reads as letters or words anywhere in the frame — not on clothing, not in the sky, not in clouds, glowing magic, light trails, or any background object. If the scene suggests lettering (a sign, a book, a glowing word), render it as plain, blank, or abstract shape instead.`;
}

function getMilestoneTitle(milestone) {
  // Keys must match the milestone tile labels in intake-express.html and
  // intake-signature.html. "Something else" falls through to the default.
  const map = {
    "Starting school": "Brave New Day",
    "New baby or sibling": "Brand-New Baby",
    "Moving to a new home": "Big Move",
    "Learning something new": "Leap of Courage",
    "Making friends": "Friend Quest",
    "Managing big feelings": "Feeling Storm",
    "A big life change": "Brave Heart",
  };
  // The milestone string can carry the parent's notes after the label
  // ("Managing big feelings. He screams when…") — match on the label only.
  const label = (milestone || '').split('. ')[0];
  return map[label] || "Big Adventure";
}

// Prefer the outline's own generated hook (specific to this story's invented
// adventure) over the static milestone table, which is the same for every
// story sharing a milestone and falls back to a generic "Big Adventure" for
// anything it doesn't recognize.
function getStoryTitle(outline, milestone) {
  const generated = outline?.[0]?.bookSubtitle;
  if (generated && typeof generated === 'string' && generated.trim()) return generated.trim();
  return getMilestoneTitle(milestone);
}

// ════════════════════════════════════════════
// EMAIL
// ════════════════════════════════════════════

// ════════════════════════════════════════════
// PDF GENERATION VIA PDFSHIFT
// ════════════════════════════════════════════

async function generatePDF(childName, chapters, child, tier, illustrations = {}, outline = null) {
  const { milestone, city, region, age } = child;
  const writtenCount = chapters.length;
  const totalCount = (outline && outline.length > writtenCount) ? outline.length : writtenCount;
  const isPreview = totalCount > writtenCount;
  const wordCount = `${(writtenCount * tier.minWords).toLocaleString()}–${(writtenCount * tier.maxWords).toLocaleString()}`;

  // Generated titles vary a lot in length ("Wobbly Tooth" vs "Robe of a Thousand
  // Spells") — sizing down the longer ones keeps a 2-line wrap from crowding the
  // "[Name] and the" line above it on the cover.
  const storyTitle = getStoryTitle(outline, milestone);
  const coverTitleFontSize = storyTitle.length > 22 ? "20pt" : storyTitle.length > 14 ? "24pt" : "28pt";

  const chaptersHtml = chapters.map((chapText, ci) => {
    const lines = chapText.split(/\n+/).filter(l => l.trim());
    const fullTitle = lines[0] || `Chapter ${ci + 1}`;
    // Split "Chapter N: Title" into number and title
    const match = fullTitle.match(/^(Chapter \d+):\s*(.+)$/);
    const chapterNum = match ? match[1] : `Chapter ${ci + 1}`;
    const chapterTitle = match ? match[2] : fullTitle;

    const rawParagraphs = lines.slice(1);

    // Check if this chapter has illustration(s) — use URL(s) directly.
    // Chapter 0's key "0-0" is already shown full-bleed as the cover, so
    // skip only that one specific key here to avoid repeating it inline —
    // "0-1", "0-2", etc. are chapter 1's own distinct interior images, same
    // as any other chapter gets from its own "{ci}-0", "{ci}-1", ... set.
    const startSub = ci === 0 ? 1 : 0;
    const chapterImages = Array.from({ length: (tier.imagesPerChap || 1) - startSub }, (_, i) => illustrations[`${ci}-${i + startSub}`]).filter(Boolean);

    // generateChapterBatch's IMAGE MARKER RULE asks the model to drop a
    // [[IMG]] marker right after the sentence each image actually depicts —
    // when it placed exactly the right number, use those positions so an
    // image lands next to the moment it illustrates instead of an arbitrary
    // nearby paragraph. An LLM won't place markers perfectly every chapter,
    // so only trust them when the count matches exactly; otherwise fall back
    // to the previous even paragraph-group split (spreading images through
    // the chapter's paragraphs rather than stacking them all up front —
    // what happened before that original fix).
    const markerCount = rawParagraphs.reduce((n, p) => n + (p.match(/\[\[IMG\]\]/g) || []).length, 0);

    let body;
    if (chapterImages.length > 0 && markerCount === chapterImages.length) {
      let imgIdx = 0;
      body = rawParagraphs.map((p) => {
        const segments = p.split('[[IMG]]');
        return segments.map((seg, i) => {
          const para = seg.trim() ? `<p>${seg.trim()}</p>` : '';
          const img = i < segments.length - 1 ? `<img src="${chapterImages[imgIdx++]}" />` : '';
          return para + img;
        }).join('');
      }).join('');
    } else {
      const bodyParagraphs = rawParagraphs.map(p => `<p>${p.replace(/\[\[IMG\]\]/g, '')}</p>`);
      if (chapterImages.length > 0 && bodyParagraphs.length > 0) {
        const groupCount = chapterImages.length + 1;
        const groupSize = Math.ceil(bodyParagraphs.length / groupCount);
        body = bodyParagraphs.slice(0, groupSize).join('');
        for (let i = 0; i < chapterImages.length; i++) {
          body += `<img src="${chapterImages[i]}" />`;
          body += bodyParagraphs.slice((i + 1) * groupSize, (i + 2) * groupSize).join('');
        }
      } else {
        body = bodyParagraphs.join('');
      }
    }

    return `
      <div class="chapter">
        <div class="chapter-number">${chapterNum}</div>
        <div class="chapter-title">${chapterTitle}</div>
        <div class="chapter-divider"></div>
        <div class="chapter-body">
          ${body}
        </div>
        <div class="chapter-end">✦</div>
      </div>
    `;
  }).join('');

  // Build TOC rows — two columns. In preview mode (writtenCount < totalCount),
  // every chapter title comes from the outline so the full arc shows as a table
  // of contents; rows beyond what's actually written in this PDF render greyed
  // out as a "coming in the full book" tease. In full-book mode every chapter is
  // written, so every row renders the same normal style.
  const tocItems = isPreview && outline
    ? outline.slice(0, totalCount).map((c, i) => ({ num: i + 1, title: c.title, included: i < writtenCount }))
    : chapters.map((chapText, ci) => {
        const firstLine = chapText.split(/\n+/)[0] || '';
        const match = firstLine.match(/^Chapter (\d+):\s*(.+)$/);
        return { num: match ? match[1] : String(ci + 1), title: match ? match[2] : firstLine, included: true };
      });

  const tocRow = (item) => {
    const numColor = item.included ? '#2d6a4f' : '#9ca3af';
    const titleColor = item.included ? '#1a1a2e' : '#9ca3af';
    const titleStyle = item.included ? 'font-weight:600;' : 'font-weight:600;font-style:italic;';
    const suffix = item.included ? '' : ' ✦';
    return '<tr>' +
      `<td style="padding:5px 8px 5px 0;width:24px;font-size:8pt;color:${numColor};font-weight:800;">${item.num}</td>` +
      `<td style="padding:5px 0;font-size:9pt;color:${titleColor};${titleStyle}">${item.title}${suffix}</td>` +
      '</tr>';
  };

  // Split the two TOC columns evenly regardless of total chapter count — not
  // hardcoded to a 30-chapter book (e.g. age<=5's 21-chapter tier).
  const tocSplit = Math.ceil(tocItems.length / 2);
  const tocRowsLeft = tocItems.slice(0, tocSplit).map(tocRow).join('');
  const tocRowsRight = tocItems.slice(tocSplit).map(tocRow).join('');

  const tocFootnote = isPreview
    ? `✦ You're previewing Chapters 1–${writtenCount}. The complete ${totalCount}-chapter story continues when you order the full book.`
    : '';

  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8"/>
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  /* Lulu print spec for pod_package_id 0550X0850... (5.5x8.5in trim, perfect bound):
     page = trim + 0.125in bleed on all sides (needed for the full-bleed cover page below).
     Content padding = bleed(0.125in) + 0.5in safety margin + gutter allowance for a
     151-400pp book (this 30-chapter book lands there), applied uniformly on both left/right
     since a single-flow HTML render can't alternate recto/verso gutter sides. */
  @page { size: 5.75in 8.75in; margin: 0; }
  /* Cream page tint is preview-only — the full book reuses this same template as
     the eventual Lulu print interior, and a full-bleed background on every page
     would add ink coverage cost there once that pipeline is wired in. */
  body { font-family: Georgia, 'Times New Roman', serif; font-size: 13pt; line-height: 1.9; color: #1a1a2e;${isPreview ? ' background: #fdfbf5; -webkit-print-color-adjust: exact; print-color-adjust: exact;' : ''} }

  /* ── COVER ── */
  .cover {
    width: 100%; height: 100vh;
    background: #1a3a2a;
    position: relative; overflow: hidden;
    page-break-after: always;
    display: flex; flex-direction: column;
  }

  /* Full bleed illustration covers the entire cover page */
  .cover-image {
    position: absolute; top: 0; left: 0;
    width: 100%; height: 100%;
    object-fit: cover;
  }

  /* Dark scrim behind the title block so text stays readable over the artwork */
  .cover-gradient {
    position: absolute; bottom: 0; left: 0;
    width: 100%; height: 58%;
    background: linear-gradient(to bottom, transparent, rgba(8,18,13,0.5) 45%, rgba(8,18,13,0.92) 100%);
  }

  /* Text panel — sits over the image + scrim, no background of its own */
  .cover-panel {
    position: absolute; bottom: 0; left: 0;
    width: 100%;
    padding: 60px 108px 48px;
    display: flex; flex-direction: column; justify-content: flex-end;
    gap: 0;
  }

  .cover-badge {
    display: inline-block;
    background: #f9c74f;
    color: #1a1a2e;
    font-family: Arial, sans-serif;
    font-size: 7.5pt;
    font-weight: 800;
    letter-spacing: .12em;
    text-transform: uppercase;
    padding: 4px 12px;
    border-radius: 20px;
    margin-bottom: 12px;
    width: fit-content;
  }

  .cover-title-line1 {
    font-family: Georgia, serif;
    font-size: 12pt;
    font-weight: 700;
    color: rgba(255,255,255,0.85);
    letter-spacing: .04em;
    margin-bottom: 12px;
    text-shadow: 0 2px 10px rgba(0,0,0,0.6);
  }

  /* Main title font-size is set inline per-story (see cover-title-main below) since
     the generated title's length varies — a long title wraps to 2 lines, and at a
     fixed 28pt with only a couple px of clearance above it, the wrapped line's
     ascenders crowded right up against cover-title-line1 above it. */
  .cover-title-main {
    font-family: Georgia, serif;
    font-weight: 900;
    color: #ffffff;
    line-height: 1.25;
    margin-bottom: 12px;
    text-shadow: 0 2px 14px rgba(0,0,0,0.65);
  }

  .cover-divider {
    width: 40px; height: 2px;
    background: rgba(255,255,255,0.25);
    margin-bottom: 10px;
  }

  .cover-meta {
    font-family: Arial, sans-serif;
    font-size: 8pt;
    color: rgba(255,255,255,0.45);
    line-height: 1.5;
    margin-bottom: 10px;
  }

  .cover-publisher {
    font-family: Arial, sans-serif;
    font-size: 7.5pt;
    color: rgba(255,255,255,0.25);
    letter-spacing: .08em;
    text-transform: uppercase;
  }

  .chapter { padding: 60px 108px; page-break-before: always; position: relative; }
  .chapter-number {
    font-family: Arial, sans-serif;
    font-size: 8pt;
    font-weight: 800;
    letter-spacing: .18em;
    text-transform: uppercase;
    color: #2d6a4f;
    margin-bottom: 6px;
  }
  .chapter-title {
    font-family: ${parseInt(age) <= 9 ? "Georgia, serif" : "Georgia, serif"};
    font-size: ${parseInt(age) <= 5 ? '22pt' : '18pt'};
    color: #1a1a2e;
    margin-bottom: 28px;
    line-height: 1.2;
    break-after: avoid; page-break-after: avoid;
  }
  .chapter-divider {
    width: 40px; height: 3px;
    background: #2d6a4f;
    margin-bottom: 28px;
    border-radius: 2px;
    break-after: avoid; page-break-after: avoid;
  }

  /* Body text — orphans/widows stop a single stray line of a paragraph
     being stranded alone at the top or bottom of a page break. */
  .chapter-body p {
    font-family: Arial, sans-serif;
    font-size: ${parseInt(age) <= 5 ? '14pt' : parseInt(age) <= 9 ? '13pt' : '12pt'};
    line-height: ${parseInt(age) <= 5 ? '2.2' : '2.0'};
    font-weight: ${parseInt(age) <= 9 ? '600' : '500'};
    color: #1a1a2e;
    margin-bottom: ${parseInt(age) <= 5 ? '1.4em' : '1.2em'};
    text-align: left;
    orphans: 3; widows: 3;
  }

  /* Drop cap on first paragraph of each chapter */
  .chapter-body p:first-child::first-letter {
    font-family: Georgia, serif;
    font-size: 4em;
    font-weight: 900;
    color: #2d6a4f;
    float: left;
    line-height: 0.75;
    margin-right: 6px;
    margin-top: 8px;
  }

  /* Illustrations — break-inside: avoid stops an image splitting across a
     page boundary (the image itself, not just its surrounding text). */
  .chapter-body img {
    width: 100%;
    max-width: 420px;
    display: block;
    margin: 2rem auto;
    border-radius: 8px;
    box-shadow: 0 3px 16px rgba(0,0,0,0.13);
    break-inside: avoid; page-break-inside: avoid;
  }

  /* Chapter end ornament — break-before: avoid keeps it with the last line
     of body text it closes, instead of risking landing alone at the top of
     a new page if the chapter text barely overflows. */
  .chapter-end {
    text-align: center;
    color: #2d6a4f;
    font-size: 16pt;
    margin-top: 2rem;
    opacity: 0.4;
    break-before: avoid; page-break-before: avoid;
  }

  /* Page footer - removed, causes overlap with PDFShift */

  /* Title page (after cover) */
  .title-page {
    height: 100vh;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    align-items: center;
    text-align: center;
    padding: 60px 108px;
    page-break-after: always;
  }
  .title-page-name {
    font-family: Arial, sans-serif;
    font-size: 10pt;
    font-weight: 800;
    letter-spacing: .15em;
    text-transform: uppercase;
    color: #2d6a4f;
    margin-bottom: 1.5rem;
  }
  .title-page-title {
    font-family: Georgia, serif;
    font-size: 28pt;
    font-weight: 900;
    color: #1a1a2e;
    line-height: 1.2;
    margin-bottom: 1rem;
  }
  .title-page-divider {
    width: 60px; height: 2px; background: #e5e7eb; margin: 0 auto 2.5rem;
  }
  .title-page-dedication {
    font-family: Arial, sans-serif;
    font-size: 11pt;
    font-style: italic;
    color: #6b7280;
    line-height: 1.8;
  }
  .title-page-publisher {
    margin-top: 2rem;
    font-family: Arial, sans-serif;
    font-size: 8pt;
    color: #b0b8c1;
    letter-spacing: .06em;
  }
</style>
</head>
<body>

  <!-- COVER -->
  <div class="cover">
    ${illustrations['0-0'] ? `<img class="cover-image" src="${illustrations['0-0']}" />` : `<div style="position:absolute;top:0;left:0;width:100%;height:100%;background:linear-gradient(135deg,#2d6a4f,#1a3a2a);"></div>`}
    <div class="cover-gradient"></div>
    <div class="cover-panel">
      <div class="cover-badge">${isPreview ? 'Story Preview' : 'A Growing Minds Original Story'}</div>
      <div class="cover-title-line1">${childName} and the</div>
      <div class="cover-title-main" style="font-size:${coverTitleFontSize};">${storyTitle}</div>
      <div class="cover-divider"></div>
      <div class="cover-meta">Written for ${childName}, age ${age} &nbsp;·&nbsp; ${city}, ${region} &nbsp;·&nbsp; ${isPreview ? `Chapters 1–${writtenCount} of ${totalCount}` : `${wordCount} words`}</div>
      <div class="cover-publisher">🌱 growingminds.io</div>
    </div>
  </div>

  <!-- TITLE PAGE -->
  <div class="title-page">
    <div>
      <div class="title-page-name">${isPreview ? 'A story preview written for' : 'A story written for'}</div>
      <div class="title-page-title">${childName} and the ${storyTitle}</div>
      <div class="title-page-divider"></div>
      <div class="title-page-dedication">
        This story was written just for ${childName},<br/>
        age ${age}, of ${city}, ${region}.<br/>
        Every adventure in these pages belongs to you.
      </div>
    </div>
    <div style="font-family:Arial,sans-serif;font-size:8pt;color:#b0b8c1;letter-spacing:.06em;margin-top:auto;padding-top:40px;">🌱 Growing Minds · growingminds.io · © ${new Date().getFullYear()}</div>
  </div>

  <!-- TABLE OF CONTENTS -->
  <div style="padding:60px 108px;page-break-before:always;page-break-after:always;">
    <div style="font-family:Arial,sans-serif;font-size:7pt;font-weight:800;letter-spacing:.18em;text-transform:uppercase;color:#2d6a4f;margin-bottom:8px;">Contents</div>
    <div style="font-family:Georgia,serif;font-size:20pt;font-weight:900;color:#1a1a2e;margin-bottom:16px;">Table of Contents</div>
    <div style="width:36px;height:2px;background:#2d6a4f;margin-bottom:24px;border-radius:2px;"></div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:0 40px;">
      <table style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif;">
        ${tocRowsLeft}
      </table>
      <table style="width:100%;border-collapse:collapse;font-family:Arial,sans-serif;">
        ${tocRowsRight}
      </table>
    </div>
    ${tocFootnote ? `<div style="margin-top:20px;padding:12px 16px;background:#f9fafb;border-radius:8px;font-family:Arial,sans-serif;font-size:8pt;color:#6b7280;">${tocFootnote}</div>` : ''}
  </div>
  ${chaptersHtml}

</body>
</html>`;

  console.log(`HTML size before PDFShift: ${Math.round(html.length / 1024)}KB`);
  const payload = JSON.stringify({
    source: html,
    landscape: false,
    use_print: false,
    margin: "0",
    // Must match Lulu's required page size for pod_package_id 0550X0850... : 5.5x8.5in
    // trim + 0.125in bleed on all sides = 5.75x8.75in. (Was "Letter" — wrong trim size.)
    format: "5.75inx8.75in",
    sandbox: false
  });

  return new Promise((resolve, reject) => {
    const auth = Buffer.from(`api:${process.env.PDFSHIFT_API_KEY}`).toString('base64');
    const options = {
      hostname: "api.pdfshift.io",
      port: 443,
      path: "/v3/convert/pdf",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "Authorization": `Basic ${auth}`
      },
      timeout: 120000
    };

    const req = https.request(options, (res) => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode === 200 || res.statusCode === 201) {
          const pdfBuffer = Buffer.concat(chunks);
          console.log(`PDF generated: ${Math.round(pdfBuffer.length / 1024)}KB`);
          resolve(pdfBuffer.toString("base64"));
        } else {
          const body = Buffer.concat(chunks).toString();
          reject(new Error(`PDFShift error ${res.statusCode}: ${body.slice(0, 200)}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("PDFShift timeout")));
    req.write(payload);
    req.end();
  });
}

// ════════════════════════════════════════════
// EMAIL
// ════════════════════════════════════════════

// Ops alert — separate from customer-facing email. Failures here must never block
// order fulfillment (a customer's book should still ship even if the alert can't
// send), so this always resolves rather than throwing.
// Purely informational — same channel as webhook.js's purchase notification, just
// fired later, once the full book actually exists to link to.
async function sendOrderNotification(subject, details) {
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const { data, error } = await resend.emails.send({
      from: process.env.RESEND_FROM_EMAIL || "Growing Minds <stories@growingminds.io>",
      to: process.env.ORDER_NOTIFICATION_EMAIL || "purchase@growingminds.io",
      subject: `📖 ${subject}`,
      text: details
    });
    if (error) throw new Error(error.message || JSON.stringify(error));
    console.log(`Order notification sent: ${subject} (id: ${data?.id})`);
  } catch (e) {
    console.error(`Order notification failed to send: ${e.message}`);
  }
}

// ════════════════════════════════════════════
// HELPERS
// ════════════════════════════════════════════

function callClaude(prompt, maxTokens) {
  const payload = JSON.stringify({
    model: "claude-sonnet-4-6",
    max_tokens: maxTokens,
    messages: [{ role: "user", content: prompt }]
  });

  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.anthropic.com",
      port: 443,
      path: "/v1/messages",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01"
      },
      // 180s was too tight once the outline prompt grew with all its rules
      // (SCENE CONTINUITY, MILESTONE CAUSALITY, IDENTITY, etc.) — a run timed
      // out client-side even though Claude would have answered. This is a
      // background Inngest job, not a live UI call, so there's no benefit to
      // failing fast; 400s stays well inside api/inngest.js's own 800s Vercel
      // maxDuration (vercel.json) while giving real headroom.
      timeout: 400000
    };

    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        try {
          const data = JSON.parse(body);
          if (data.error) return reject(new Error(data.error.message));
          resolve(data.content[0].text.trim());
        } catch(e) {
          reject(new Error("Claude parse error: " + body.slice(0, 200)));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Claude timeout")));
    req.write(payload);
    req.end();
  });
}

// ════════════════════════════════════════════
// UPSTASH REDIS CHAPTER STORAGE
// ════════════════════════════════════════════

async function redisRequest(command, args) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  const payload = JSON.stringify([command, ...args]);

  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const options = {
      hostname: urlObj.hostname,
      port: 443,
      path: "/",
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      },
      timeout: 30000
    };
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        try {
          const parsed = JSON.parse(data);
          resolve(parsed.result);
        } catch(e) {
          reject(new Error(`Redis parse error: ${data.slice(0, 100)}`));
        }
      });
    });
    req.on("error", reject);
    req.on("timeout", () => reject(new Error("Redis timeout")));
    req.write(payload);
    req.end();
  });
}

async function saveChaptersToRedis(storyId, priorChapters, newChapters) {
  const allChapters = [...priorChapters, ...newChapters];
  // The preview's chapters must still be here whenever the customer upgrades to
  // the full book, which can happen well outside a 2h window.
  await redisRequest("SET", [`story:${storyId}`, JSON.stringify(allChapters), "EX", STORY_DATA_TTL]);
  console.log(`Saved ${allChapters.length} chapters to Redis for ${storyId}`);
}

async function getChaptersFromRedis(storyId) {
  const data = await redisRequest("GET", [`story:${storyId}`]);
  if (!data) return [];
  try { return JSON.parse(data); }
  catch(e) { return []; }
}

async function deleteChaptersFromRedis(storyId) {
  await redisRequest("DEL", [`story:${storyId}`]);
  console.log(`Deleted Redis key story:${storyId}`);
}

async function saveIllustrationsToRedis(storyId, newIllustrations) {
  // Not a short TTL — the preview's cover must still be findable whenever the
  // customer upgrades to the full book, which can happen well outside a 2h window.
  for (const [key, url] of Object.entries(newIllustrations)) {
    await redisRequest("SET", [`img:${storyId}:${key}`, url, "EX", STORY_DATA_TTL]);
  }
  console.log(`Saved ${Object.keys(newIllustrations).length} illustration URLs to Redis for ${storyId}`);
}

// Records one image that failed automatic age/size verification (see
// verifyAndRetry) even after retries, so send-approval-request can point the
// human reviewer at just that image instead of the whole book — the human
// eye reviews the rare flagged exception, not every page.
async function flagIllustrationForReview(storyId, key, issues) {
  try {
    await redisRequest("RPUSH", [`flaggedimages:${storyId}`, JSON.stringify({ key, issues })]);
    await redisRequest("EXPIRE", [`flaggedimages:${storyId}`, STORY_DATA_TTL]);
  } catch (e) {
    console.error(`Failed to record flagged illustration ${key} for ${storyId}: ${e.message}`);
  }
}

async function getFlaggedIllustrations(storyId) {
  try {
    const raw = await redisRequest("LRANGE", [`flaggedimages:${storyId}`, "0", "-1"]);
    return (raw || []).map((s) => {
      try { return JSON.parse(s); } catch (e) { return null; }
    }).filter(Boolean);
  } catch (e) {
    console.error(`Failed to read flagged illustrations for ${storyId}: ${e.message}`);
    return [];
  }
}

// ════════════════════════════════════════════
// GEMINI IMAGE COST TRACKING (diagnostic logging only)
// ════════════════════════════════════════════
//
// Rough per-image Gemini cost estimates, sourced from the pricing note in
// getStoryTier's comment (confirmed against real orders for 2K real-time/
// batch and 4K real-time — $0.134 / $0.067 / $0.24 respectively). Reference
// and room images (1K) have no confirmed per-image rate recorded anywhere in
// this codebase — the value here is an estimate, not a confirmed price. A
// verifier-triggered retry (verifyRetries) always regenerates through the
// real-time path (see verifyAndRetry), so it's priced at the 2K real-time
// rate even when the original attempt being retried was the 4K cover —
// slightly imprecise for a retried cover, close enough for an
// order-of-magnitude estimate. visionChecks (the Claude vision calls that
// verifyIllustrationScale makes) are counted but never priced here — that's
// a separate Anthropic bill, not Gemini, and this file has no Claude
// per-call cost estimate recorded anywhere to reuse.
const IMAGE_COST_ESTIMATES = {
  reference1K: 0.05,
  room1K: 0.05,
  cover4K: 0.24,
  interiorBatch2K: 0.067,
  interiorRealtime2K: 0.134,
  verifyRetries: 0.134,
};

async function logImageCost(storyId, category, count = 1) {
  try {
    await redisRequest("HINCRBY", [`costlog:${storyId}`, category, count]);
    await redisRequest("EXPIRE", [`costlog:${storyId}`, STORY_DATA_TTL]);
  } catch (e) {
    console.error(`Failed to log image cost (${category}) for ${storyId}: ${e.message}`);
  }
}

// Reads back every category logged for this story (preview + full order
// share one storyId, so this is cumulative across both) and logs a single
// line with per-category counts and a total dollar estimate — see
// IMAGE_COST_ESTIMATES for what's exact vs. approximate. Only reflects
// generations made AFTER this logging existed; it can't reconstruct cost
// from before this was added.
async function logCostSummary(storyId) {
  try {
    const raw = await redisRequest("HGETALL", [`costlog:${storyId}`]);
    const counts = {};
    for (let i = 0; i < (raw || []).length; i += 2) counts[raw[i]] = parseInt(raw[i + 1], 10) || 0;
    let total = 0;
    for (const [category, rate] of Object.entries(IMAGE_COST_ESTIMATES)) {
      total += (counts[category] || 0) * rate;
    }
    console.log(`Gemini cost estimate for ${storyId}: ${JSON.stringify(counts)} (visionChecks is Claude/Anthropic, excluded from the $ total) ≈ $${total.toFixed(2)}`);
  } catch (e) {
    console.error(`Failed to read cost summary for ${storyId}: ${e.message}`);
  }
}

async function getIllustrationsFromRedis(storyId) {
  const result = {};
  try {
    const keysResult = await redisRequest("KEYS", [`img:${storyId}:*`]);
    if (!keysResult || !Array.isArray(keysResult)) return {};
    for (const redisKey of keysResult) {
      const imageKey = redisKey.replace(`img:${storyId}:`, '');
      const url = await redisRequest("GET", [redisKey]);
      if (url) result[imageKey] = url;
    }
    console.log(`Retrieved ${Object.keys(result).length} illustration URLs from Redis`);
  } catch(e) {
    console.error(`Error retrieving illustrations: ${e.message}`);
  }
  return result;
}

function decodeStoryData(token) {
  try {
    // Strip surrounding quotes if Redis returned them
    let t = token;
    if (t && t.startsWith('"') && t.endsWith('"')) t = t.slice(1, -1);
    return JSON.parse(Buffer.from(t, "base64url").toString("utf-8"));
  } catch { return null; }
}

async function saveStoryToAirtable(storyId, customerEmail, childName, child, chapters, printQuality = "standard") {
  const baseId = process.env.AIRTABLE_BASE_ID;
  const token  = process.env.AIRTABLE_TOKEN;
  if (!baseId || !token) { console.log("No Airtable credentials — skipping story save"); return; }

  const { age, milestone, city, region } = child;
  const fullStory = chapters.join('\n\n---\n\n').replace(/\[\[IMG\]\]/g, '');
  const wordCount = fullStory.split(/\s+/).length;

  const payload = JSON.stringify({
    records: [{
      fields: {
        "Story ID":   storyId,
        "Child Age":  parseInt(age) || 0,
        "Milestone":  milestone || "",
        "City":       `${city}, ${region}`,
        "Full Story": fullStory.slice(0, 100000), // Airtable long text limit
        "Word Count": wordCount,
        "Print Quality": printQuality,
        "Created At": new Date().toISOString().split("T")[0]
      }
    }]
  });

  return new Promise((resolve, reject) => {
    const options = {
      hostname: "api.airtable.com",
      port: 443,
      path: `/v0/${baseId}/Stories`,
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      },
      timeout: 30000
    };
    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(`Airtable Stories ${res.statusCode}: ${body.slice(0, 80)}`);
        } else {
          // Non-blocking: training-data save failure shouldn't stop order fulfillment/cleanup,
          // but must be a visible error, not a silent log line, so it can actually be noticed.
          console.error(`Airtable Stories FAILED ${res.statusCode}: ${body.slice(0, 200)}`);
        }
        resolve();
      });
    });
    req.on("error", (e) => { console.error(`Airtable Stories request error: ${e.message}`); resolve(); });
    req.write(payload);
    req.end();
  });
}
