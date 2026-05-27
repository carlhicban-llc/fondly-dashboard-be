"use strict";

const { initializeApp } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");

const { computeAccountRollup, writeRollup } = require("./src/computeRollup");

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
