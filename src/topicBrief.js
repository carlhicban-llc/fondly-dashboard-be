"use strict";

// Generates a creative brief for a trending topic so a video editor can use it
// as a reference to make a new reel in that theme.
//
// Briefs are cached in a separate doc from the topics themselves so they
// survive cron refreshes:
//   flamingo_account_reels_meta/topic_briefs
//     briefs: { [slug]: { topic, brief: {...}, generated_at } }

const { FieldValue } = require("firebase-admin/firestore");
const { getOpenAIClient } = require("./openaiClient");

const MODEL = "gpt-4o-mini";
const BRIEFS_DOC_PATH = ["flamingo_account_reels_meta", "topic_briefs"];

function slugify(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 80);
}

const SYSTEM_PROMPT = `You write reference briefs for short-form video editors who will create new Instagram Reels inside an existing trending theme.

You will be given:
- The trending topic name and description
- 2-3 example captions from real reels that fit this theme
- Combined engagement metrics across the matching reels
- The accounts where this theme has appeared

You CANNOT see the actual videos. Infer the format/vibe from captions + metrics.

Return JSON with this exact shape:
{
  "style": "1 short phrase naming the format/genre (max 6 words).",
  "description": "A natural-language paragraph (3-5 sentences) that paints the picture of what to make. Talk like you're briefing a friend.",
  "hook": "What happens in the first 3 seconds to stop the scroll. One sentence.",
  "key_beats": ["3-5 short bullet beats moving the video from start to end."],
  "on_screen_text_examples": ["2-4 short example phrases the editor could overlay on the video"],
  "tone": "Vibe in 2-4 adjectives.",
  "caption_template": "A ready-to-use Instagram caption (under 200 chars) that fits this theme. Editor can swap in specifics.",
  "why_it_works": "1-2 sentences inferring why this theme performs based on the metrics (e.g. 'shares >> likes → DM-forward energy')."
}

Keep it readable and actionable, not corporate.`;

function buildUserPrompt({ topic, description, exampleCaptions, accounts, metrics }) {
  return [
    `Trending topic: ${topic}`,
    `Description: ${description}`,
    "",
    "Example captions from real reels in this theme:",
    ...exampleCaptions.map((c, i) => `  ${i + 1}. "${c.replace(/\s+/g, " ").trim()}"`),
    "",
    `Combined metrics across matching reels:`,
    `  views: ${metrics.total_views || 0}`,
    `  likes: ${metrics.total_likes || 0}`,
    `  comments: ${metrics.total_comments || 0}`,
    `  shares: ${metrics.total_shares || 0}`,
    `  saved: ${metrics.total_saved || 0}`,
    `  total_interactions: ${metrics.total_interactions || 0}`,
    `  reels: ${metrics.reel_count || 0}`,
    "",
    `Accounts where this theme appears: ${accounts.join(", ")}`,
    "",
    `Now return the editor brief as JSON per the schema.`,
  ].join("\n");
}

async function generateBrief(db, payload) {
  const client = await getOpenAIClient(db);
  const completion = await client.chat.completions.create({
    model: MODEL,
    response_format: { type: "json_object" },
    temperature: 0.7,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(payload) },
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
    on_screen_text_examples: Array.isArray(parsed.on_screen_text_examples)
      ? parsed.on_screen_text_examples.filter((t) => typeof t === "string")
      : [],
    tone: typeof parsed.tone === "string" ? parsed.tone : "",
    caption_template:
      typeof parsed.caption_template === "string" ? parsed.caption_template : "",
    why_it_works:
      typeof parsed.why_it_works === "string" ? parsed.why_it_works : "",
    model: MODEL,
  };
}

async function getOrGenerateTopicBrief(db, input) {
  const { topic, regenerate = false } = input;
  const slug = slugify(topic);
  if (!slug) throw new Error("Empty topic — cannot slugify.");

  const briefsRef = db.collection(BRIEFS_DOC_PATH[0]).doc(BRIEFS_DOC_PATH[1]);

  if (!regenerate) {
    const snap = await briefsRef.get();
    if (snap.exists) {
      const data = snap.data() || {};
      const cached = data.briefs && data.briefs[slug];
      if (cached && cached.brief && cached.brief.description) {
        return { slug, brief: cached.brief, cached: true };
      }
    }
  }

  const brief = await generateBrief(db, {
    topic: input.topic,
    description: input.description || "",
    exampleCaptions: Array.isArray(input.example_captions)
      ? input.example_captions
      : [],
    accounts: Array.isArray(input.accounts) ? input.accounts : [],
    metrics: {
      total_views: input.total_views,
      total_likes: input.total_likes,
      total_comments: input.total_comments,
      total_shares: input.total_shares,
      total_saved: input.total_saved,
      total_interactions: input.total_interactions,
      reel_count: input.reel_count,
    },
  });

  await briefsRef.set(
    {
      briefs: {
        [slug]: {
          topic: input.topic,
          brief,
          generated_at: FieldValue.serverTimestamp(),
        },
      },
    },
    { merge: true }
  );

  return { slug, brief, cached: false };
}

module.exports = { getOrGenerateTopicBrief, slugify };
