// Match the embedded module by stable Google tab IDs, not display names.
export const budgetSheetGids = [
  "1670988984", "715191170", "1288685133", "1504272791",
  "1651929286", "21424830", "1042125038", "955484465",
  "1997687741", "449201554", "874584096", "1089574858",
] as const;

type SheetsGet = (path: string) => Promise<unknown>;

export async function readBudgetSheetRows(get: SheetsGet): Promise<Record<string, string[][]>> {
  const metadata = await get("?fields=sheets(properties(sheetId,title))") as {
    sheets?: Array<{ properties?: { sheetId?: number; title?: string } }>;
  };
  if (!Array.isArray(metadata?.sheets)) throw new Error("Budget Sheet tab metadata is unavailable.");

  const tabs = new Map(metadata.sheets.map(({ properties }) => [String(properties?.sheetId), properties?.title]));
  const requests = budgetSheetGids.flatMap((gid) => {
    const title = tabs.get(gid);
    return typeof title === "string" && title
      ? [{ gid, range: `'${title.replace(/'/g, "''")}'` }]
      : [];
  });
  if (!requests.length) throw new Error("Budget Sheet has none of the configured tabs.");

  const params = new URLSearchParams({
    majorDimension: "ROWS",
    valueRenderOption: "FORMATTED_VALUE",
    fields: "valueRanges(values)",
  });
  for (const request of requests) params.append("ranges", request.range);
  const result = await get(`/values:batchGet?${params}`) as {
    valueRanges?: Array<{ values?: unknown[][] }>;
  };
  if (!Array.isArray(result?.valueRanges) || result.valueRanges.length !== requests.length) {
    throw new Error("Budget Sheet returned an incomplete batch of tabs.");
  }

  return Object.fromEntries(result.valueRanges.map((range, index) => {
    if (!range || (range.values !== undefined && !Array.isArray(range.values))) {
      throw new Error("Budget Sheet returned invalid tab data.");
    }
    // Keep empty rows/cells in place: the existing parser and guarded writes
    // depend on source row and column numbers. The API omits trailing blanks.
    const rows = (range.values ?? []).map((row) => {
      if (!Array.isArray(row)) throw new Error("Budget Sheet returned an invalid row.");
      return row.map((cell) => String(cell ?? "").trim());
    });
    return [requests[index].gid, rows];
  }));
}
