import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { budgetSheetGids, readBudgetSheetRows } from "../src/lib/budget-utilize/sheet-read-protocol.ts";

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");

test("private Budget reads batch only allowed tab IDs, even when a tab is renamed", async () => {
  const calls = [];
  const rows = await readBudgetSheetRows(async (path) => {
    calls.push(path);
    if (calls.length === 1) {
      return { sheets: [
        { properties: { sheetId: 1042125038, title: "ไซต์ใหม่" } },
        { properties: { sheetId: 1670988984, title: "CHOD's sheet" } },
        { properties: { sheetId: 42, title: "Not part of this menu" } },
      ] };
    }
    return { valueRanges: [
      { values: [[" Header ", "", "1,200.00"], [], ["2", "note\nline", true]] },
      { range: "ไซต์ใหม่!A1:B2" },
    ] };
  });
  assert.equal(calls.length, 2);
  const actual = new URL(calls[1], "https://example.test");
  assert.equal(actual.pathname, "/values:batchGet");
  assert.equal(actual.searchParams.get("valueRenderOption"), "FORMATTED_VALUE");
  assert.deepEqual(actual.searchParams.getAll("ranges"), ["'CHOD''s sheet'", "'ไซต์ใหม่'"]);
  assert.deepEqual(rows, {
    1670988984: [["Header", "", "1,200.00"], [], ["2", "note\nline", "true"]],
    1042125038: [],
  });
  assert.equal(Object.hasOwn(rows, "42"), false);
  assert.equal(Object.hasOwn(rows, "715191170"), false);
});

test("private Budget reads reject a truncated batch rather than shifting site data", async () => {
  await assert.rejects(readBudgetSheetRows(async (path) => path.startsWith("?")
    ? { sheets: [{ properties: { sheetId: 1670988984, title: "CHOD 1" } }] }
    : { valueRanges: [] }), /incomplete batch/);
});

test("Budget snapshot keeps the exact workspace tab set and uses protected server-only Sheets access", async () => {
  const [app, reader, route, dashboard, health] = await Promise.all([
    read("../budget-utilize-app-dist/app.js"),
    read("../src/lib/budget-utilize/sheet-reader.ts"),
    read("../src/app/api/budget-utilize-app/[...path]/route.ts"),
    read("../src/lib/budget-utilize/budget-utilize-data.ts"),
    read("../src/app/api/health/route.ts"),
  ]);
  const tabIds = Array.from(app.matchAll(/\{ tab: "[^"]+", gid: "(\d+)", group:/g), (match) => match[1]);
  assert.deepEqual(tabIds, [...budgetSheetGids]);
  assert.match(reader, /import "server-only"/);
  assert.match(reader, /auth\/spreadsheets\.readonly/);
  assert.match(route, /getApiUser\("Projects"\)/);
  assert.match(route, /await assertProjectAccess\(\);\s*if \(!user\).*?401[\s\S]*requested === "api\/sheet-snapshot"/);
  assert.match(route, /"Cache-Control": "private, no-store"/);
  assert.match(route, /finally\s*\{\s*invalidateBudgetSheetSnapshot\(\)/);
  assert.match(app, /loadData\(\{\s*fresh: true,\s*preferredTaskId/);
  assert.doesNotMatch(app, /privateKey|access_token|oauth2\.googleapis/);
  assert.match(dashboard, /readBudgetSheetSnapshot\(\)/);
  assert.match(health, /readBudgetSheetSnapshot\(\)/);
  for (const source of [app, reader, route, dashboard, health]) {
    assert.doesNotMatch(source, /export\?format=csv&gid/);
  }
});
