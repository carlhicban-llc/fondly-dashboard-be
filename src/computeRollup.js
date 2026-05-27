"use strict";

const { FieldValue } = require("firebase-admin/firestore");

const METRIC_KEYS = [
  "likes",
  "comments",
  "views",
  "saved",
  "shares",
  "reach",
  "bio_link_clicked",
];

const FLAT_FALLBACKS = {
  bio_link_clicked: ["link_taps"],
  saved: ["saves"],
};

function readNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readPostMetric(data, key) {
  if (!data) return null;

  const nested = data.metrics && data.metrics.current && data.metrics.current[key];
  const nestedNum = readNumber(nested);
  if (nestedNum !== null) return nestedNum;

  const flat = readNumber(data[key]);
  if (flat !== null) return flat;

  for (const alt of FLAT_FALLBACKS[key] || []) {
    const v = readNumber(data[alt]);
    if (v !== null) return v;
    const nestedAlt = readNumber(
      data.metrics && data.metrics.current && data.metrics.current[alt]
    );
    if (nestedAlt !== null) return nestedAlt;
  }

  return null;
}

function readTakenAtSeconds(data) {
  if (!data) return null;
  const candidates = [data.taken_at, data.timestamp, data.posted_at];
  for (const c of candidates) {
    if (typeof c === "number" && Number.isFinite(c)) {
      return c > 1e12 ? Math.floor(c / 1000) : c;
    }
    if (c && typeof c === "object" && typeof c.seconds === "number") {
      return c.seconds;
    }
    if (typeof c === "string") {
      const parsed = Date.parse(c);
      if (!Number.isNaN(parsed)) return Math.floor(parsed / 1000);
    }
  }
  return null;
}

function emptyTotals() {
  const out = {};
  for (const key of METRIC_KEYS) out[key] = null;
  return out;
}

async function computeAccountRollup(db, accountId) {
  const postsSnap = await db
    .collection("accounts")
    .doc(accountId)
    .collection("posts")
    .get();

  const totals = emptyTotals();
  let lastPostAt = null;
  let postCount = 0;

  postsSnap.forEach((doc) => {
    const data = doc.data();
    postCount += 1;
    const t = readTakenAtSeconds(data);
    if (t != null && (lastPostAt == null || t > lastPostAt)) lastPostAt = t;
    for (const key of METRIC_KEYS) {
      const v = readPostMetric(data, key);
      if (v == null) continue;
      totals[key] = (totals[key] || 0) + v;
    }
  });

  return {
    posts: postCount,
    last_post_at: lastPostAt,
    ...totals,
    updated_at: FieldValue.serverTimestamp(),
  };
}

async function writeRollup(db, accountId, rollup) {
  await db
    .collection("accounts")
    .doc(accountId)
    .set({ metrics_rollup: rollup }, { merge: true });
}

module.exports = {
  METRIC_KEYS,
  computeAccountRollup,
  writeRollup,
};
