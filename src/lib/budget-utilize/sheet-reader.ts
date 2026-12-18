import "server-only";

import { createSign } from "node:crypto";
import { getGoogleServiceAccountConfig } from "@/lib/google/service-account";
import { readBudgetSheetRows } from "./sheet-read-protocol";

const DEFAULT_SPREADSHEET_ID = "1NmVPZkEGxeUvIQYsuoyF7L9Xhjn03zH5RZvDf8UJ2Po";
const tokenUrl = "https://oauth2.googleapis.com/token";
const readOnlyScope = "https://www.googleapis.com/auth/spreadsheets.readonly";
const snapshotTtlMs = 30_000;

type Snapshot = { rowsByGid: Record<string, string[][]>; loadedAt: string };
let cache: { snapshot: Snapshot; expiresAt: number } | undefined;
let inFlight: Promise<Snapshot> | undefined;
let tokenCache: { token: string; expiresAt: number } | undefined;

export class BudgetSheetReadError extends Error {
  constructor(message: string, readonly httpStatus = 502) {
    super(message);
    this.name = "BudgetSheetReadError";
  }
}

export function budgetSpreadsheetId() {
  return process.env.GOOGLE_SHEET_ID_BUDGET_UTILIZE?.trim() || DEFAULT_SPREADSHEET_ID;
}

async function getReadToken() {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 60_000) return tokenCache.token;
  const { email, privateKey } = getGoogleServiceAccountConfig();
  if (!email || !privateKey) throw new BudgetSheetReadError("Budget Sheet service account is not configured.", 503);

  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const unsigned = encode({ alg: "RS256", typ: "JWT" }) + "." + encode({
    iss: email, scope: readOnlyScope, aud: tokenUrl, iat: now, exp: now + 300,
  });
  let assertion: string;
  try {
    assertion = unsigned + "." + createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url");
  } catch {
    throw new BudgetSheetReadError("Budget Sheet service account key is invalid.", 503);
  }
  const response = await fetch(tokenUrl, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
  });
  const payload = await response.json().catch(() => null) as {
    access_token?: string; expires_in?: number;
  } | null;
  if (!response.ok || !payload?.access_token) {
    throw new BudgetSheetReadError(`Budget Sheet service account authentication failed (HTTP ${response.status}).`, 503);
  }
  tokenCache = { token: payload.access_token, expiresAt: Date.now() + (Number(payload.expires_in) || 300) * 1000 };
  return payload.access_token;
}

async function readSnapshot(): Promise<Snapshot> {
  const spreadsheetId = encodeURIComponent(budgetSpreadsheetId());
  const token = await getReadToken();
  const signal = AbortSignal.timeout(12_000);
  const rowsByGid = await readBudgetSheetRows(async (path) => {
    const response = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal,
    });
    if (response.status === 401) {
      tokenCache = undefined;
      throw new BudgetSheetReadError("Google rejected the Budget Sheet service account (HTTP 401).", 503);
    }
    if (response.status === 403 || response.status === 404) {
      throw new BudgetSheetReadError(`Google denied access to the Budget Sheet (HTTP ${response.status}). Verify the workbook ID and service-account sharing.`, 503);
    }
    if (response.status === 429) {
      throw new BudgetSheetReadError("Google Sheets rate limit reached (HTTP 429). Try again in a minute.", 503);
    }
    if (!response.ok) throw new BudgetSheetReadError(`Budget Sheet read failed (HTTP ${response.status}).`);
    return response.json();
  });
  return { rowsByGid, loadedAt: new Date().toISOString() };
}

export function readBudgetSheetSnapshot({ fresh = false } = {}): Promise<Snapshot> {
  if (inFlight) return inFlight;
  if (!fresh && cache && cache.expiresAt > Date.now()) return Promise.resolve(cache.snapshot);
  const request = readSnapshot().then((snapshot) => {
    if (inFlight === request) cache = { snapshot, expiresAt: Date.now() + snapshotTtlMs };
    return snapshot;
  }).finally(() => {
    if (inFlight === request) inFlight = undefined;
  });
  inFlight = request;
  return request;
}

export function invalidateBudgetSheetSnapshot() {
  cache = undefined;
  inFlight = undefined;
}
