import { businessScore } from "./row-helpers";
import type { AnalyzedRow } from "./types";

const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

function formatPhonesForSheet(phones: string[]): string {
  return phones
    .map((p) => p.trim())
    .filter((p) => p && !/^-/.test(p))
    .join(", ");
}

function neutralizeFormula(str: string): string {
  return FORMULA_TRIGGER_RE.test(str) ? `'${str}` : str;
}

export function escapeCsvCell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const safe = neutralizeFormula(String(value ?? ""));
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function sortRowsByScore(rows: AnalyzedRow[]): AnalyzedRow[] {
  return [...rows].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.companyOrEventName.localeCompare(b.companyOrEventName);
  });
}

function buildExportMatrix(
  rows: AnalyzedRow[],
  options: { includeRank?: boolean; includeAddress?: boolean } = {}
): { headers: string[]; dataRows: Array<Array<string | number>> } {
  const sorted = sortRowsByScore(rows);
  const headers = [
    ...(options.includeRank ? ["Rank"] : []),
    "Website",
    "Company/Event Name",
    "Type",
    "Event Type",
    "Score",
    "Organizer Name",
    "Emails",
    "Phones",
    ...(options.includeAddress ? ["Address"] : []),
    "City",
    "State",
    "Country",
    "Notes",
  ];

  const dataRows = sorted.map((r, idx) => [
    ...(options.includeRank ? [idx + 1] : []),
    r.website,
    r.companyOrEventName,
    r.type,
    r.eventType,
    businessScore(r) ?? "",
    r.organizerName,
    r.emails.join(", "),
    formatPhonesForSheet(r.phones),
    ...(options.includeAddress ? [r.address] : []),
    r.city,
    r.state,
    r.country,
    r.notes,
  ]);

  return { headers, dataRows };
}

export function csvHeader(options: { includeRank?: boolean; includeAddress?: boolean } = {}): string {
  return [
    ...(options.includeRank ? ["Rank"] : []), "Website", "Company/Event Name", "Type", "Event Type", "Score",
    "Organizer Name", "Emails", "Phones", ...(options.includeAddress ? ["Address"] : []),
    "City", "State", "Country", "Notes",
  ].map(escapeCsvCell).join(",");
}

export function csvResultLine(row: AnalyzedRow, rank: number, options: { includeRank?: boolean; includeAddress?: boolean } = {}): string {
  return [
    ...(options.includeRank ? [rank] : []), row.website, row.companyOrEventName, row.type, row.eventType, businessScore(row) ?? "",
    row.organizerName, row.emails.join(", "), formatPhonesForSheet(row.phones),
    ...(options.includeAddress ? [row.address] : []), row.city, row.state, row.country, row.notes,
  ].map(escapeCsvCell).join(",");
}

/**
 * Generates CSV matching the user's exact output format:
 * Website,Company/Event Name,Type,Event Type,Score,Organizer Name,Emails,Phones,City,State,Country,Notes
 * Optionally includes Rank and Address columns.
 */
export function buildCsv(
  rows: AnalyzedRow[],
  options: { includeRank?: boolean; includeAddress?: boolean } = {}
): string {
  const { headers, dataRows } = buildExportMatrix(rows, options);
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const cells of dataRows) {
    lines.push(cells.map(escapeCsvCell).join(","));
  }
  return lines.join("\r\n");
}

/**
 * Generates TSV ready to paste directly into Google Sheets with formula-injection protection.
 */
export function buildTsvForSheets(
  rows: AnalyzedRow[],
  options: { includeRank?: boolean; includeAddress?: boolean } = {}
): string {
  const { headers, dataRows } = buildExportMatrix(rows, options);
  const clean = (val: string | number) => {
    if (typeof val === "number") return String(val);
    return neutralizeFormula(
      String(val ?? "")
        .replace(/[\t\r\n]+/g, " ")
        .trim()
    );
  };

  const lines = [headers.join("\t")];
  for (const cells of dataRows) {
    lines.push(cells.map(clean).join("\t"));
  }
  return lines.join("\n");
}
