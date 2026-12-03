import { writeSpreadsheetFile } from "@/lib/spreadsheet";
import type { AttendanceRecord } from "@/lib/api";

export function exportAttendance(records: AttendanceRecord[]): void {
  if (records.length === 0) return;
  const rows = records.map((r) => [
    r.type,
    r.fullName,
    r.program ?? "",
    r.training ?? "",
    r.className ?? "",
    r.date,
    r.time ?? "",
  ]);
  const worksheetRows = [
    ["Type", "Full Name", "Program", "Training", "Class Name", "Date", "Time"],
    ...rows,
  ];
  const date = new Date().toISOString().slice(0, 10);
  writeSpreadsheetFile(`attendance-${date}.xlsx`, "Attendance", worksheetRows);
}