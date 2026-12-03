/**
 * Single entry point for every spreadsheet read/write in the app.
 *
 * Why this module exists:
 * - Spreadsheet parsing/writing is isolated here so UI components never import
 *   the engine directly. The engine is loaded on demand (`import("xlsx")`), so
 *   the initial bundle does not pay for a library that only runs when someone
 *   imports or exports a file.
 * - Uploads are capped (size, rows, columns) before the parser sees them and
 *   the payload is checked against workbook/ZIP signatures.
 * - Exports are sanitized against CSV/Excel formula injection (a cell starting
 *   with `=`, `@`, `+cmd`, `-cmd`, TAB or CR would otherwise be executed by
 *   Excel when the file is opened).
 * - `xlsx` is pinned to the maintained SheetJS 0.20.x tarball in package.json,
 *   which carries the fixes for the npm 0.18.5 prototype-pollution and ReDoS
 *   advisories.
 */

/** Uploads above this size are rejected before the parser sees them. */
export const SPREADSHEET_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
/** A training-center roster/backup stays far below this. */
export const SPREADSHEET_MAX_ROWS = 20_000;
/** Header width guard for pathological files (backup restores union many tables). */
export const SPREADSHEET_MAX_COLUMNS = 256;

export type SpreadsheetRow = unknown[];

export interface ReadSpreadsheetOptions {
  /** `false` returns the displayed text (dates as text) instead of raw serials. */
  raw?: boolean;
  /** Value used for empty cells. Omit to keep `undefined` (xlsx default). */
  defval?: unknown;
  maxBytes?: number;
  maxRows?: number;
  maxColumns?: number;
}

/** Thrown for invalid, oversized or unsupported spreadsheets. */
export class SpreadsheetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpreadsheetError";
  }
}

type XlsxModule = typeof import("xlsx");

let xlsxPromise: Promise<XlsxModule> | null = null;

/** Loads the engine once and keeps the promise for later calls. */
async function loadXlsx(): Promise<XlsxModule> {
  if (!xlsxPromise) {
    xlsxPromise = import("xlsx").catch((error: unknown) => {
      // Let a later call retry instead of caching a rejected promise forever.
      xlsxPromise = null;
      throw error;
    });
  }
  return xlsxPromise;
}

/** ZIP (`xlsx`/`xlsm`) and legacy OLE (`xls`) signatures. */
function looksLikeWorkbook(bytes: Uint8Array): boolean {
  if (bytes.length >= 4) {
    const zip =
      bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
    if (zip) return true;
  }
  if (bytes.length >= 8) {
    return (
      bytes[0] === 0xd0 &&
      bytes[1] === 0xcf &&
      bytes[2] === 0x11 &&
      bytes[3] === 0xe0 &&
      bytes[4] === 0xa1 &&
      bytes[5] === 0xb1 &&
      bytes[6] === 0x1a &&
      bytes[7] === 0xe1
    );
  }
  return false;
}

/** Text payloads (csv/tsv) must not look like arbitrary binary. */
function looksLikeDelimitedText(bytes: Uint8Array): boolean {
  const scan = bytes.subarray(0, Math.min(bytes.length, 4096));
  for (const byte of scan) {
    if (byte === 0x00) return false;
  }
  return true;
}

function assertReadable(bytes: Uint8Array, maxBytes: number): void {
  if (bytes.length === 0) {
    throw new SpreadsheetError("The spreadsheet file is empty.");
  }
  if (bytes.length > maxBytes) {
    const label =
      maxBytes >= 1024 * 1024
        ? `${Math.round(maxBytes / (1024 * 1024))} MB`
        : `${Math.round(maxBytes / 1024)} KB`;
    throw new SpreadsheetError(`The spreadsheet is larger than ${label}.`);
  }
  if (!looksLikeWorkbook(bytes) && !looksLikeDelimitedText(bytes)) {
    throw new SpreadsheetError("Unsupported spreadsheet format.");
  }
}

async function readRowsFromBytes(
  bytes: Uint8Array,
  options: ReadSpreadsheetOptions = {},
): Promise<SpreadsheetRow[]> {
  const maxBytes = options.maxBytes ?? SPREADSHEET_MAX_BYTES;
  const maxRows = options.maxRows ?? SPREADSHEET_MAX_ROWS;
  const maxColumns = options.maxColumns ?? SPREADSHEET_MAX_COLUMNS;

  assertReadable(bytes, maxBytes);

  const XLSX = await loadXlsx();
  // Derived from `read` so this keeps compiling if the engine renames or stops
  // exporting its WorkBook type (xlsx 0.20 no longer exposes it as a property).
  let workbook: ReturnType<XlsxModule["read"]>;
  try {
    // `sheetRows` stops the parser early instead of materialising a huge sheet.
    workbook = XLSX.read(bytes, { type: "array", sheetRows: maxRows + 1 });
  } catch {
    throw new SpreadsheetError("The spreadsheet could not be read.");
  }

  const sheetName = workbook.SheetNames[0];
  const sheet = sheetName ? workbook.Sheets[sheetName] : undefined;
  if (!sheet) return [];

  const rows = XLSX.utils.sheet_to_json<SpreadsheetRow>(sheet, {
    header: 1,
    blankrows: false,
    raw: options.raw,
    defval: options.defval,
  });

  if (rows.length > maxRows) {
    throw new SpreadsheetError(`The spreadsheet has more than ${maxRows} rows.`);
  }
  const widest = rows.reduce((width, row) => Math.max(width, row.length), 0);
  if (widest > maxColumns) {
    throw new SpreadsheetError(
      `The spreadsheet has more than ${maxColumns} columns.`,
    );
  }
  return rows;
}

/** Reads the first sheet of an uploaded `.xlsx` / `.xls` / `.csv` file. */
export async function readSpreadsheetRows(
  file: File | Blob,
  options: ReadSpreadsheetOptions = {},
): Promise<SpreadsheetRow[]> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  return readRowsFromBytes(bytes, options);
}

/** Reads the first sheet of already-loaded bytes (used by the restore flow). */
export async function readSpreadsheetRowsFromBytes(
  bytes: Uint8Array,
  options: ReadSpreadsheetOptions = {},
): Promise<SpreadsheetRow[]> {
  return readRowsFromBytes(bytes, options);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** `Date` → `HH:mm` (local time). */
export function dateToTimeString(value: Date): string {
  return `${pad2(value.getHours())}:${pad2(value.getMinutes())}`;
}

/** `Date` → `YYYY-MM-DD` (local time, no UTC shift). */
export function dateToDayString(value: Date): string {
  return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
}

/**
 * Excel time serial (e.g. 0.5) → `HH:mm`; falls back to "" on bad input.
 * Implemented locally so importing a CSV never needs to load the engine.
 */
export function formatSpreadsheetTime(value: number): string {
  if (!Number.isFinite(value)) return "";
  const minutesInDay = 24 * 60;
  const dayFraction = ((value % 1) + 1) % 1;
  const minutes = Math.round(dayFraction * minutesInDay) % minutesInDay;
  return `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}`;
}

// ---------------------------------------------------------------- export --

const ALWAYS_UNSAFE = /^[=@]/;
/** `+cmd`/`-cmd` are risky; `+216...`, `-12.5` and lone signs are not. */
const UNSAFE_SIGN = /^[+-](?![0-9.,\s]|$)/;

/**
 * Neutralises CSV/Excel formula injection while leaving ordinary text and
 * numeric-looking phone amounts untouched. Excel hides the leading apostrophe.
 */
export function sanitizeSpreadsheetCell(value: unknown): unknown {
  if (typeof value !== "string" || value.length === 0) return value;
  if (/^[\t\r\n]/.test(value) || ALWAYS_UNSAFE.test(value) || UNSAFE_SIGN.test(value)) {
    return `'${value}`;
  }
  return value;
}

function sanitizeRows(rows: SpreadsheetRow[]): SpreadsheetRow[] {
  return rows.map((row) => row.map(sanitizeSpreadsheetCell));
}

/** Builds workbook bytes without triggering a download. */
export async function spreadsheetWorkbookBytes(
  sheetName: string,
  rows: SpreadsheetRow[],
): Promise<ArrayBuffer> {
  const XLSX = await loadXlsx();
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(sanitizeRows(rows)),
    sheetName,
  );
  return XLSX.write(workbook, {
    bookType: "xlsx",
    type: "array",
  }) as ArrayBuffer;
}

/** Builds a one-sheet workbook and downloads it as `fileName`. */
export async function writeSpreadsheetFile(
  fileName: string,
  sheetName: string,
  rows: SpreadsheetRow[],
): Promise<void> {
  const XLSX = await loadXlsx();
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet(sanitizeRows(rows)),
    sheetName,
  );
  XLSX.writeFile(workbook, fileName);
}
