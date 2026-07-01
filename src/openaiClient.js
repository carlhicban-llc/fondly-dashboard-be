"use strict";

// Mirrors fondly/functions/utils/openaiClient.js — reads the shared API key
// from Firestore settings/openaiClient.apiKey so we don't duplicate secrets.

const OpenAI = require("openai");

let cachedKey = null;
let cachedClient = null;

async function getOpenAIKey(db) {
  if (cachedKey) return cachedKey;
  const snap = await db.collection("settings").doc("openaiClient").get();
  if (!snap.exists || !snap.data().apiKey) {
    throw new Error("settings/openaiClient missing or has no apiKey field");
  }
  cachedKey = snap.data().apiKey;
  return cachedKey;
}

async function getOpenAIClient(db) {
  if (cachedClient) return cachedClient;
  const apiKey = await getOpenAIKey(db);
  cachedClient = new OpenAI({ apiKey });
  return cachedClient;
}

module.exports = { getOpenAIClient };
