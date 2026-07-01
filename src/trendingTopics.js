"use strict";

// Trending-topics analyzer: takes the top-20 reels by total_interactions from
// every owned account, sends captions + metrics to GPT, and stores the top 10
// recurring themes in a single Firestore doc the dashboard reads.
//
// Cached at: flamingo_account_reels_meta/trending_topics

const { FieldValue } = require("firebase-admin/firestore");
const { getOpenAIClient } = require("./openaiClient");

const MODEL = "gpt-4o-mini";
const PER_ACCOUNT = 20;
const TOP_TOPICS = 10;
const TARGET_DOC_PATH = ["flamingo_account_reels_meta", "trending_topics"];

const SYSTEM_PROMPT = `You analyze Instagram Reel captions across multiple owned accounts and identify the top recurring content themes.

You will be given a numbered list of reels (caption, account, engagement metrics). You return the top ${TOP_TOPICS} trending topics that appear across multiple reels and/or accounts.

Return JSON with this exact shape:
{
  "topics": [
    {
      "topic": "Short 3-6 word label naming the theme",
      "description": "1-2 sentences in plain language explaining what kinds of reels fall under this theme and why it works.",
      "reel_indexes": [3, 7, 12, 18],
      "example_captions": ["caption verbatim", "caption verbatim"]
    }
  ]
}

Rules:
- reel_indexes MUST be the numeric indexes (1-based) of reels from the input list that belong to the topic. Be thorough — list every reel that fits, not just examples. The server uses these to compute totals.
- Rank topics by combined frequency AND engagement (a theme that recurs across 5 reels with massive shares beats a 6-reel theme with weak metrics).
- Each topic must apply to at least 2 reels — no one-offs.
- example_captions must be verbatim from the input (pick 2-3 strongest examples).
- description must be readable and useful for someone deciding what to make next, not abstract.
- Do NOT include hashtag spam in the topic label or description.
- Return exactly ${TOP_TOPICS} topics if there's enough material, fewer if not.`;

async function loadTopReelsPerAccount(db, perAccount = PER_ACCOUNT) {
  const accountsSnap = await db.collection("flamingo_account_reels").get();

  const results = [];
  for (const accDoc of accountsSnap.docs) {
    const reelsSnap = await accDoc.ref
      .collection("reels")
      .orderBy("total_interactions", "desc")
      .limit(perAccount)
      .get();

    for (const r of reelsSnap.docs) {
      const d = r.data();
      results.push({
        account_name: accDoc.id,
        id: r.id,
        caption: typeof d.caption === "string" ? d.caption : "",
        views: typeof d.views === "number" ? d.views : 0,
        likes: typeof d.likes === "number" ? d.likes : 0,
        comments: typeof d.comments === "number" ? d.comments : 0,
        shares: typeof d.shares === "number" ? d.shares : 0,
        saved: typeof d.saved === "number" ? d.saved : 0,
        total_interactions:
          typeof d.total_interactions === "number" ? d.total_interactions : 0,
      });
    }
  }
  return results;
}

function buildUserPrompt(reels) {
  const lines = reels.map((r, i) => {
    const cap = (r.caption || "").replace(/\s+/g, " ").slice(0, 200).trim();
    return `${i + 1}. [${r.account_name}] views=${r.views} engagement=${r.total_interactions} shares=${r.shares} saved=${r.saved} | "${cap}"`;
  });
  return [
    `Here are the top reels (one per line):`,
    "",
    ...lines,
    "",
    `Now return the top ${TOP_TOPICS} trending topics as JSON per the schema.`,
  ].join("\n");
}

async function analyzeWithOpenAI(db, reels) {
  if (reels.length === 0) {
    return { topics: [], total_reels_analyzed: 0, accounts_analyzed: 0 };
  }
  const client = await getOpenAIClient(db);
  const completion = await client.chat.completions.create({
    model: MODEL,
    response_format: { type: "json_object" },
    temperature: 0.4,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: buildUserPrompt(reels) },
    ],
  });

  const raw = completion.choices?.[0]?.message?.content || "{}";
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new Error(`OpenAI returned invalid JSON: ${e.message}`);
  }

  const topicsRaw = Array.isArray(parsed.topics) ? parsed.topics : [];
  const topics = topicsRaw.slice(0, TOP_TOPICS).map((t) => {
    const rawIndexes = Array.isArray(t.reel_indexes) ? t.reel_indexes : [];
    const matchedReels = rawIndexes
      .map((idx) => {
        const n = typeof idx === "number" ? idx : parseInt(idx, 10);
        if (!Number.isFinite(n)) return null;
        // 1-based input, 0-based array
        const reel = reels[n - 1];
        return reel || null;
      })
      .filter(Boolean);

    let total_views = 0;
    let total_likes = 0;
    let total_comments = 0;
    let total_shares = 0;
    let total_saved = 0;
    let total_interactions = 0;
    const accountSet = new Set();
    for (const r of matchedReels) {
      total_views += r.views;
      total_likes += r.likes;
      total_comments += r.comments;
      total_shares += r.shares;
      total_saved += r.saved;
      total_interactions += r.total_interactions;
      accountSet.add(r.account_name);
    }

    return {
      topic: typeof t.topic === "string" ? t.topic : "",
      description: typeof t.description === "string" ? t.description : "",
      example_captions: Array.isArray(t.example_captions)
        ? t.example_captions.filter((c) => typeof c === "string").slice(0, 3)
        : [],
      reel_count: matchedReels.length,
      accounts: Array.from(accountSet),
      total_views,
      total_likes,
      total_comments,
      total_shares,
      total_saved,
      total_interactions,
    };
  });

  const accounts_analyzed = new Set(reels.map((r) => r.account_name)).size;
  return {
    topics,
    total_reels_analyzed: reels.length,
    accounts_analyzed,
  };
}

async function computeAndStoreTrendingTopics(db) {
  const reels = await loadTopReelsPerAccount(db);
  const analysis = await analyzeWithOpenAI(db, reels);
  const payload = {
    ...analysis,
    model: MODEL,
    generated_at: FieldValue.serverTimestamp(),
  };
  await db
    .collection(TARGET_DOC_PATH[0])
    .doc(TARGET_DOC_PATH[1])
    .set(payload, { merge: false });
  return payload;
}

module.exports = {
  computeAndStoreTrendingTopics,
  loadTopReelsPerAccount,
};
