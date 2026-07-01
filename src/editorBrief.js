"use strict";

// Generates a "recreate-this-reel" brief for a video editor, using the reel's
// caption + engagement metrics. The model never sees the actual video — the
// brief is inferred from text + numbers only, so it's framed as a directional
// pitch the editor reads to understand the vibe.

const { FieldValue } = require("firebase-admin/firestore");
const { getOpenAIClient } = require("./openaiClient");

const MODEL = "gpt-4o-mini";

const SYSTEM_PROMPT = `You write short, scannable video briefs for short-form video editors who will recreate Instagram Reels that performed well.

You will be given:
- The original reel's caption
- Its engagement metrics (views, likes, comments, shares, saves)
- The account it ran on

You CANNOT see the actual video. Infer style and vibe from the caption + numbers, and be honest when you're guessing.

Return a JSON object with these exact fields:
{
  "style": "1 short phrase naming the format/genre (e.g. 'POV picker', 'Aesthetic voiceover', 'Couple-banter skit', 'Caption-driven montage'). Max 6 words.",
  "description": "A natural-language paragraph (3-5 sentences) the editor reads to picture the video. Talk like you're briefing a friend on what to make — what happens, the feel, the energy. No jargon.",
  "hook": "What happens in the first 3 seconds to stop the scroll. One sentence.",
  "key_beats": ["3-5 short bullet beats that move the video from start to end. Each is one short sentence."],
  "tone": "Vibe in 2-4 adjectives (e.g. 'Warm, dreamy, sincere').",
  "why_it_worked": "1-2 sentences inferring what about this reel made it perform, based on the metrics. If shares >> likes, mention DM-forwardability. If saves are high, mention rewatch/reference value. Be specific."
}

Guidelines:
- Keep it readable and energetic, not corporate.
- If the caption is sparse, lean on the account context + metrics for vibe.
- Don't invent specific shots you can't justify from the data.`;

function buildUserPrompt({ accountName, reel }) {
  const captionLine = reel.caption
    ? `Caption: """${reel.caption.replace(/\s+/g, " ").trim()}"""`
    : "Caption: (none)";

  return [
    `Account: ${accountName}`,
    captionLine,
    "Metrics:",
    `  views: ${reel.views ?? 0}`,
    `  likes: ${reel.likes ?? 0}`,
    `  comments: ${reel.comments ?? 0}`,
    `  shares: ${reel.shares ?? 0}`,
    `  saved: ${reel.saved ?? 0}`,
    `  total_interactions: ${reel.total_interactions ?? 0}`,
    `  reach: ${reel.reach ?? 0}`,
    reel.timestamp ? `Posted: ${reel.timestamp}` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

async function generateBrief(db, { accountName, reel }) {
  const client = await getOpenAIClient(db);
  const completion = await client.chat.completions.create({
    model: MODEL,
    response_format: { type: "json_object" },
    temperature: 0.7,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt({ accountName, reel }) },
    ],
  });

  const raw = completion.choices?.[0]?.message?.content || "{}";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`OpenAI returned invalid JSON: ${e.message}`);
  }

  return {
    style: typeof parsed.style === "string" ? parsed.style : "",
    description: typeof parsed.description === "string" ? parsed.description : "",
    hook: typeof parsed.hook === "string" ? parsed.hook : "",
    key_beats: Array.isArray(parsed.key_beats)
      ? parsed.key_beats.filter((b) => typeof b === "string")
      : [],
    tone: typeof parsed.tone === "string" ? parsed.tone : "",
    why_it_worked:
      typeof parsed.why_it_worked === "string" ? parsed.why_it_worked : "",
    model: MODEL,
    generated_at: FieldValue.serverTimestamp(),
  };
}

async function getOrGenerateEditorBrief(
  db,
  { accountName, reelId, regenerate = false }
) {
  const reelRef = db
    .collection("flamingo_account_reels")
    .doc(accountName)
    .collection("reels")
    .doc(reelId);

  const reelSnap = await reelRef.get();
  if (!reelSnap.exists) {
    throw new Error(`Reel ${reelId} not found under ${accountName}`);
  }

  const reel = reelSnap.data();

  if (!regenerate && reel.editor_brief && reel.editor_brief.description) {
    return { brief: reel.editor_brief, cached: true };
  }

  const brief = await generateBrief(db, { accountName, reel });
  await reelRef.set({ editor_brief: brief }, { merge: true });
  return { brief, cached: false };
}

module.exports = { generateBrief, getOrGenerateEditorBrief };
