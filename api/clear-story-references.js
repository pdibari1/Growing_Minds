// api/clear-story-references.js — Admin tool to clear a story's cached
// reference images (main character, companion, invented creature, named
// people — see getOrCreateCharacterReference/getOrCreateCompanionReference in
// api/inngest.js) so the next run regenerates them fresh instead of reusing
// what's cached. Useful after changing how references are generated (e.g.
// resolution, prompt wording) for a story that already has old references
// cached. Does NOT touch chapters, outline, or already-generated interior/
// cover illustrations — those are separate Redis keys/Blob files.
//
// Usage: POST /api/clear-story-references?secret=ADMIN_WEBHOOK_SECRET
// Body: { storyId }

const { del } = require("@vercel/blob");
const { redisRequest, parseIllustrationPeople } = require("./inngest");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const secret = req.query.secret;
  if (!secret || secret !== process.env.ADMIN_WEBHOOK_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const { storyId } = req.body || {};
  if (!storyId) return res.status(400).json({ error: "Missing storyId" });

  try {
    const customDetails = await redisRequest("GET", [`customdetails:${storyId}`]);
    const namedPeople = parseIllustrationPeople(customDetails);

    const keys = [
      `charref:${storyId}`,
      `companionref:${storyId}`,
      `inventedcreatureref:${storyId}`,
      ...namedPeople.map((p) => `personref:${storyId}:${p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`),
    ];

    const cleared = [];
    for (const key of keys) {
      const url = await redisRequest("GET", [key]);
      if (!url) continue;
      try {
        await del(url);
      } catch (e) {
        console.error(`Blob delete failed for ${key} (${url}): ${e.message}`);
      }
      await redisRequest("DEL", [key]);
      cleared.push(key);
    }

    console.log(`Cleared reference caches for ${storyId}: ${cleared.join(', ') || '(none found)'}`);
    return res.status(200).json({ success: true, storyId, cleared });
  } catch (err) {
    console.error("clear-story-references failed:", err.message);
    return res.status(500).json({ error: err.message });
  }
};
