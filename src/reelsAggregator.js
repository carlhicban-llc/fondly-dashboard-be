"use strict";

// Reels aggregator for owned Flamingo IG accounts.
//
// For each owned account (sourced from Firestore settings/link_taps_tokens.tokens):
//   - fetch followers_count via Meta Graph
//   - paginate /{user_id}/media collecting items where media_product_type === 'REELS'
//   - for each reel, fetch likes/comments + insights (reach/saved/shares/views/total_interactions)
//   - write account-level totals to `flamingo_account_reels/{account_name}`
//   - write per-reel docs to `flamingo_account_reels/{account_name}/reels/{reel_id}`
//
// Tokens map shape in settings/link_taps_tokens:
//   { tokens: { [accountName]: { token: "...", user_id: "..." }, ... } }

const { FieldValue } = require("firebase-admin/firestore");

const GRAPH_BASE = "https://graph.instagram.com";
const PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 15000;
const REEL_METRIC_CONCURRENCY = 5;
const ACCOUNT_CONCURRENCY = 4;
const FIRESTORE_BATCH_LIMIT = 450;
const EXPIRED_TOKEN_CODE = 190;

async function metaGet(path, params) {
  const url = new URL(`${GRAPH_BASE}${path.startsWith("/") ? path : `/${path}`}`);
  for (const [k, v] of Object.entries(params || {})) {
    if (v != null) url.searchParams.set(k, String(v));
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    const data = await resp.json();
    if (!resp.ok || (data && data.error)) {
      const err = (data && data.error) || { message: `HTTP ${resp.status}` };
      const e = new Error(`Meta API ${err.code || resp.status}: ${err.message}`);
      e.code = err.code;
      throw e;
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

async function metaGetUrl(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    const data = await resp.json();
    if (!resp.ok || (data && data.error)) {
      const err = (data && data.error) || { message: `HTTP ${resp.status}` };
      const e = new Error(`Meta API ${err.code || resp.status}: ${err.message}`);
      e.code = err.code;
      throw e;
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  async function worker() {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

async function loadOwnedTokens(db) {
  const snap = await db.collection("settings").doc("link_taps_tokens").get();
  if (!snap.exists) return {};
  const data = snap.data() || {};
  if (!data.tokens || typeof data.tokens !== "object") return {};
  return data.tokens;
}

async function fetchFollowersCount(userId, token) {
  const data = await metaGet(`/${userId}`, {
    fields: "followers_count,media_count,username",
    access_token: token,
  });
  return {
    followers_count: typeof data.followers_count === "number" ? data.followers_count : null,
    media_count: typeof data.media_count === "number" ? data.media_count : null,
    username: data.username || null,
  };
}

async function listAllReels(userId, token) {
  let url =
    `${GRAPH_BASE}/${userId}/media?fields=id,media_product_type&limit=${PAGE_LIMIT}` +
    `&access_token=${encodeURIComponent(token)}`;
  const reels = [];
  let pages = 0;
  while (url && pages < 500) {
    const d = await metaGetUrl(url);
    for (const it of d.data || []) {
      if (it.media_product_type === "REELS") reels.push(it.id);
    }
    url = (d.paging && d.paging.next) || null;
    pages++;
  }
  return reels;
}

async function fetchReelMetrics(id, token) {
  const [info, insights] = await Promise.all([
    metaGet(`/${id}`, {
      fields: "like_count,comments_count,timestamp,permalink,caption",
      access_token: token,
    }),
    metaGet(`/${id}/insights`, {
      metric: "reach,saved,shares,total_interactions,views",
      access_token: token,
    }).catch(() => ({ data: [] })),
  ]);

  const ins = {};
  for (const e of insights.data || []) {
    const v = e.values && e.values[0] ? e.values[0].value : 0;
    ins[e.name] = typeof v === "number" ? v : 0;
  }

  return {
    id,
    permalink: info.permalink || null,
    caption: info.caption || null,
    timestamp: info.timestamp || null,
    likes: info.like_count || 0,
    comments: info.comments_count || 0,
    views: ins.views || 0,
    reach: ins.reach || 0,
    shares: ins.shares || 0,
    saved: ins.saved || 0,
    total_interactions: ins.total_interactions || 0,
  };
}

function emptyTotals() {
  return {
    likes: 0,
    comments: 0,
    views: 0,
    reach: 0,
    shares: 0,
    saved: 0,
    total_interactions: 0,
  };
}

function addTotals(totals, reel) {
  totals.likes += reel.likes;
  totals.comments += reel.comments;
  totals.views += reel.views;
  totals.reach += reel.reach;
  totals.shares += reel.shares;
  totals.saved += reel.saved;
  totals.total_interactions += reel.total_interactions;
}

async function writeReelsInBatches(db, accountName, reels) {
  const colRef = db
    .collection("flamingo_account_reels")
    .doc(accountName)
    .collection("reels");

  for (let i = 0; i < reels.length; i += FIRESTORE_BATCH_LIMIT) {
    const slice = reels.slice(i, i + FIRESTORE_BATCH_LIMIT);
    const batch = db.batch();
    for (const r of slice) {
      batch.set(
        colRef.doc(r.id),
        { ...r, updated_at: FieldValue.serverTimestamp() },
        { merge: true }
      );
    }
    await batch.commit();
  }
}

async function aggregateAccount(db, accountName, creds) {
  const { token, user_id: userId } = creds;
  const accountDocRef = db.collection("flamingo_account_reels").doc(accountName);
  const startedAt = Date.now();

  if (!token || !userId) {
    await accountDocRef.set(
      {
        account_name: accountName,
        error: "Missing token or user_id",
        token_expired: false,
        last_updated_at: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { account: accountName, status: "skipped", reason: "missing creds" };
  }

  let profile;
  try {
    profile = await fetchFollowersCount(userId, token);
  } catch (err) {
    const tokenExpired = err.code === EXPIRED_TOKEN_CODE;
    await accountDocRef.set(
      {
        account_name: accountName,
        user_id: userId,
        token_expired: tokenExpired,
        error: err.message,
        last_updated_at: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { account: accountName, status: "failed", reason: err.message };
  }

  let reelIds;
  try {
    reelIds = await listAllReels(userId, token);
  } catch (err) {
    await accountDocRef.set(
      {
        account_name: accountName,
        user_id: userId,
        username: profile.username,
        followers_count: profile.followers_count,
        media_count: profile.media_count,
        token_expired: err.code === EXPIRED_TOKEN_CODE,
        error: `listAllReels: ${err.message}`,
        last_updated_at: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
    return { account: accountName, status: "failed", reason: err.message };
  }

  const reels = await mapLimit(reelIds, REEL_METRIC_CONCURRENCY, async (id) => {
    try {
      return await fetchReelMetrics(id, token);
    } catch (err) {
      return { id, _error: err.message };
    }
  });

  const successful = reels.filter((r) => !r._error);
  const failed = reels.length - successful.length;
  const totals = emptyTotals();
  let lastReelAt = null;
  for (const r of successful) {
    addTotals(totals, r);
    if (r.timestamp) {
      const ms = Date.parse(r.timestamp);
      if (!Number.isNaN(ms)) {
        const secs = Math.floor(ms / 1000);
        if (lastReelAt == null || secs > lastReelAt) lastReelAt = secs;
      }
    }
  }

  await writeReelsInBatches(db, accountName, successful);

  await accountDocRef.set(
    {
      account_name: accountName,
      user_id: userId,
      username: profile.username,
      followers_count: profile.followers_count,
      media_count: profile.media_count,
      reels_count: successful.length,
      last_reel_at: lastReelAt,
      total_likes: totals.likes,
      total_comments: totals.comments,
      total_views: totals.views,
      total_reach: totals.reach,
      total_shares: totals.shares,
      total_saved: totals.saved,
      total_interactions: totals.total_interactions,
      token_expired: false,
      error: null,
      reels_fetch_failed: failed,
      last_updated_at: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );

  return {
    account: accountName,
    status: "ok",
    reels_count: successful.length,
    failed,
    durationMs: Date.now() - startedAt,
  };
}

async function aggregateAllAccounts(db) {
  const tokens = await loadOwnedTokens(db);
  const entries = Object.entries(tokens);
  if (entries.length === 0) {
    return { total: 0, results: [], error: "No tokens found in settings/link_taps_tokens" };
  }

  const results = await mapLimit(entries, ACCOUNT_CONCURRENCY, ([name, creds]) =>
    aggregateAccount(db, name, creds).catch((err) => ({
      account: name,
      status: "failed",
      reason: err.message,
    }))
  );

  return { total: entries.length, results };
}

module.exports = {
  aggregateAccount,
  aggregateAllAccounts,
  loadOwnedTokens,
};
