"use strict";

// Count reels per owned Flamingo IG account via the Meta Graph API.
//
// For each account we call /{ig-user-id}/media?fields=media_product_type with
// pagination, then count items where media_product_type === 'REELS'.
// Tokens/user_ids mirror functions/metaMetricsRefreshCron.js OWNED_ACCOUNTS.

const GRAPH_BASE = "https://graph.instagram.com";
const PAGE_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 15000;

const OWNED_ACCOUNTS = {
  flamingocardsapp: {
    token: "IGAAO3afekOl5BZAFlZAQWlzZAmVjYThNOThBalVkbEhCNWVLVGlmUHNrRVZAkemNfbC04TlQzakpENW13OV9fZAHE5Vm15VlJHaTZAxelpRZAFNDNktUZA3JOWEJLUUJCSkV6TV9sRDM4SkdyYlF3TldGQzczbU0tTWJrZAlc3c0NyZAlZAjTQZDZD",
    user_id: "17841468906097941",
  },
  flamingoappreels: {
    token: "IGAAO3afekOl5BZAGFPWV9MeDVtMnNpTUIxQ0NzU3IwcTVQUzlMMjBVY29yQ1p5aDhBOVNtZAzktTTFVNEI2R1hXa3NDQ1QzR0gxYnJ6VGFER29jU2ZATcGY0ZAG9TcG1MX3g2Y2hNVmVnZA2l4R0FmMnBnVWxxVV9ERm9PNmlMUlRIZAwZDZD",
    user_id: "17841463938587647",
  },
  "flamingo.quizzes": {
    token: "IGAAO3afekOl5BZAE9KM0ZAPeEp4b21sbjZACMXh2ZAm5ITmdfakpLU0VXZA3ppenhld3VXcS00YmhTQklDUDdpQXRwZA2hTUnotbVV5ZAEZAfcWcwanJpRHV6RWZAJWThTV1dra2pxUGZAVMkYwUlhPVng2MkJBa0ZAmTVpJU2ZAzOGRqS05xSQZDZD",
    user_id: "17841467639794038",
  },
  "flamingo.cards_": {
    token: "IGAAO3afekOl5BZAFlaamIxdmg4UXEybU9EV3lrNllVSUh0QnVGeVVqWFVPbk9jSHFBT1pzLXlNdG5PMnpZAcmRkT0IwLXprUjIyMUo3b0VNV0hDNEpQTDUwd0RaN2V6R21iSUdpdEljR195RlRESU5qWUk5UzlEZAkYtRDF0X1VCbwZDZD",
    user_id: "17841466206976855",
  },
  "flamingo.besties_": {
    token: "IGAAO3afekOl5BZAE0zWWhsejZAqbkVLTFcydFBVVXRNNTNkRWZABX3NGWWFyY1JkV1ZAtS0M3VHNjNHdCM25nY1JEMURvSjB5OENjMTd4YThBNjE2WWFiLVFvQnB1M3N1T0M3ZAmY3ekpGeU9zamc3dlhVN19kSHIySHIzVklXSno2ZAwZDZD",
    user_id: "17841469528971228",
  },
  "flamingo.app.reels": {
    token: "IGAAO3afekOl5BZAGF3RExkS1pPVGhWeTNISklXSzB5amNlRE01bUhZAYVVQVTZAjZAFZA6SkY2YTE2UnpZAZAzllTG9Ma2RrTDh4THFoNzRfVlBJVXpFRU1EVXhoYmtrMEx0WHJNZATcydWtFRmp5OXhKYjVyQ3pxWFdkSVFSM2lHVDMyOAZDZD",
    user_id: "17841461353553723",
  },
};

async function fetchJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
  try {
    const resp = await fetch(url, { signal: ctrl.signal });
    const data = await resp.json();
    if (!resp.ok || (data && data.error)) {
      const err = (data && data.error) || { message: `HTTP ${resp.status}` };
      throw new Error(`Meta API ${err.code || resp.status}: ${err.message}`);
    }
    return data;
  } finally {
    clearTimeout(t);
  }
}

async function countReelsForAccount(userId, token) {
  let url =
    `${GRAPH_BASE}/${userId}/media` +
    `?fields=media_product_type&limit=${PAGE_LIMIT}` +
    `&access_token=${encodeURIComponent(token)}`;

  let count = 0;
  while (url) {
    const data = await fetchJson(url);
    for (const item of data.data || []) {
      if (item.media_product_type === "REELS") count += 1;
    }
    url = (data.paging && data.paging.next) || null;
  }
  return count;
}

async function countOwnedReels() {
  const entries = Object.entries(OWNED_ACCOUNTS);
  const results = await Promise.all(
    entries.map(async ([accountname, { user_id, token }]) => {
      const numberOfReels = await countReelsForAccount(user_id, token);
      return { accountname, numberOfReels };
    })
  );
  return results;
}

module.exports = {
  OWNED_ACCOUNTS,
  countOwnedReels,
  countReelsForAccount,
};
