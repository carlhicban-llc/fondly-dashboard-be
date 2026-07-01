"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");

const { computeAccountRollup, writeRollup } = require("./src/computeRollup");
const {
  aggregateAccount,
  aggregateAllAccounts,
  loadOwnedTokens,
} = require("./src/reelsAggregator");
const { getOrGenerateEditorBrief } = require("./src/editorBrief");
const { computeAndStoreTrendingTopics } = require("./src/trendingTopics");
const { getOrGenerateTopicBrief } = require("./src/topicBrief");

initializeApp();
const db = getFirestore();

const ALLOWED_EMAIL_DOMAIN = "thehonestapp.com";
const CONCURRENCY = 10;

function requireAdmin(request) {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Sign-in required.");
  }
  const email = (auth.token && auth.token.email) || "";
  if (!email.toLowerCase().endsWith(`@${ALLOWED_EMAIL_DOMAIN}`)) {
    throw new HttpsError(
      "permission-denied",
      `Only @${ALLOWED_EMAIL_DOMAIN} accounts can run this.`
    );
  }
  return auth;
}

async function rollupAllAccounts() {
  const start = Date.now();
  const snap = await db.collection("accounts").get();
  const ids = snap.docs.map((d) => d.id);

  let ok = 0;
  let failed = 0;
  const failures = [];

  for (let i = 0; i < ids.length; i += CONCURRENCY) {
    const batch = ids.slice(i, i + CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(async (id) => {
        const rollup = await computeAccountRollup(db, id);
        await writeRollup(db, id, rollup);
        return id;
      })
    );
    for (let j = 0; j < results.length; j++) {
      const r = results[j];
      if (r.status === "fulfilled") {
        ok += 1;
      } else {
        failed += 1;
        failures.push({ id: batch[j], error: r.reason && r.reason.message });
      }
    }
  }

  const durationMs = Date.now() - start;
  logger.info("[dashboardRollup] complete", {
    total: ids.length,
    ok,
    failed,
    durationMs,
    failures: failures.slice(0, 10),
  });
  return { total: ids.length, ok, failed, durationMs };
}

exports.dashboardRollupCron = onSchedule(
  {
    schedule: "every 60 minutes",
    timeZone: "UTC",
    memory: "512MiB",
    timeoutSeconds: 540,
    region: "us-central1",
  },
  async () => {
    await rollupAllAccounts();
  }
);

exports.dashboardRecomputeAllRollups = onCall(
  {
    memory: "512MiB",
    timeoutSeconds: 540,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    logger.info("[dashboardRecomputeAllRollups] triggered", {
      by: auth.token.email,
    });
    return await rollupAllAccounts();
  }
);

exports.dashboardRecomputeAccountRollup = onCall(
  {
    memory: "256MiB",
    timeoutSeconds: 120,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    const accountId = ((request.data && request.data.account) || "").toString();
    if (!accountId) {
      throw new HttpsError("invalid-argument", "Missing 'account' in data.");
    }
    logger.info("[dashboardRecomputeAccountRollup] triggered", {
      accountId,
      by: auth.token.email,
    });
    const rollup = await computeAccountRollup(db, accountId);
    await writeRollup(db, accountId, rollup);
    return { ok: true, account: accountId, rollup };
  }
);

exports.reelsAggregationCron = onSchedule(
  {
    schedule: "every 72 hours",
    timeZone: "UTC",
    memory: "1GiB",
    timeoutSeconds: 540,
    region: "us-central1",
  },
  async () => {
    const start = Date.now();
    const summary = await aggregateAllAccounts(db);
    logger.info("[reelsAggregationCron] aggregation complete", {
      total: summary.total,
      durationMs: Date.now() - start,
      results: summary.results,
    });
    try {
      const trending = await computeAndStoreTrendingTopics(db);
      logger.info("[reelsAggregationCron] trending topics refreshed", {
        topics: trending.topics.length,
        reels: trending.total_reels_analyzed,
      });
    } catch (err) {
      logger.error("[reelsAggregationCron] trending topics failed", {
        error: err.message,
      });
    }
  }
);

exports.recomputeAllReelsAggregation = onCall(
  {
    memory: "1GiB",
    timeoutSeconds: 540,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    logger.info("[recomputeAllReelsAggregation] triggered", {
      by: auth.token.email,
    });
    const summary = await aggregateAllAccounts(db);
    try {
      const trending = await computeAndStoreTrendingTopics(db);
      logger.info("[recomputeAllReelsAggregation] trending topics refreshed", {
        topics: trending.topics.length,
        reels: trending.total_reels_analyzed,
      });
      return { ...summary, trending };
    } catch (err) {
      logger.error("[recomputeAllReelsAggregation] trending topics failed", {
        error: err.message,
      });
      return { ...summary, trending_error: err.message };
    }
  }
);

exports.recomputeAccountReelsAggregation = onCall(
  {
    memory: "512MiB",
    timeoutSeconds: 540,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    const accountName = ((request.data && request.data.account) || "").toString();
    if (!accountName) {
      throw new HttpsError("invalid-argument", "Missing 'account' in data.");
    }
    const tokens = await loadOwnedTokens(db);
    const creds = tokens[accountName];
    if (!creds) {
      throw new HttpsError(
        "not-found",
        `No token found for '${accountName}' in settings/link_taps_tokens.`
      );
    }
    logger.info("[recomputeAccountReelsAggregation] triggered", {
      accountName,
      by: auth.token.email,
    });
    return await aggregateAccount(db, accountName, creds);
  }
);

exports.recomputeTrendingTopics = onCall(
  {
    memory: "512MiB",
    timeoutSeconds: 300,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    logger.info("[recomputeTrendingTopics] triggered", { by: auth.token.email });
    try {
      return await computeAndStoreTrendingTopics(db);
    } catch (err) {
      logger.error("[recomputeTrendingTopics] failed", { error: err.message });
      throw new HttpsError("internal", err.message);
    }
  }
);

exports.generateTopicBrief = onCall(
  {
    memory: "256MiB",
    timeoutSeconds: 60,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    const data = request.data || {};
    const topic = (data.topic || "").toString();
    if (!topic) {
      throw new HttpsError("invalid-argument", "Missing 'topic' in data.");
    }
    logger.info("[generateTopicBrief] triggered", {
      topic,
      regenerate: Boolean(data.regenerate),
      by: auth.token.email,
    });
    try {
      return await getOrGenerateTopicBrief(db, data);
    } catch (err) {
      logger.error("[generateTopicBrief] failed", {
        topic,
        error: err.message,
      });
      throw new HttpsError("internal", err.message);
    }
  }
);

exports.generateEditorBrief = onCall(
  {
    memory: "256MiB",
    timeoutSeconds: 60,
    region: "us-central1",
  },
  async (request) => {
    const auth = requireAdmin(request);
    const accountName = ((request.data && request.data.account) || "").toString();
    const reelId = ((request.data && request.data.reelId) || "").toString();
    const regenerate = Boolean(request.data && request.data.regenerate);
    if (!accountName || !reelId) {
      throw new HttpsError(
        "invalid-argument",
        "Missing 'account' or 'reelId' in data."
      );
    }
    logger.info("[generateEditorBrief] triggered", {
      accountName,
      reelId,
      regenerate,
      by: auth.token.email,
    });
    try {
      return await getOrGenerateEditorBrief(db, {
        accountName,
        reelId,
        regenerate,
      });
    } catch (err) {
      logger.error("[generateEditorBrief] failed", {
        accountName,
        reelId,
        error: err.message,
      });
      throw new HttpsError("internal", err.message);
    }
  }
);
