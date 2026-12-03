import { writeSpreadsheetFile } from "@/lib/spreadsheet";
import type { Teacher } from "./TeacherForm";

export function exportTeachers(teachers: Teacher[]): void {
  if (teachers.length === 0) return;
  const rows = teachers.map((t) => [
    t.fullName,
    t.specialty,
    t.jobTitle ?? "",
    t.company ?? "",
    t.location ?? "",
    t.education ?? "",
    t.phone,
    t.email,
  ]);
  const worksheetRows = [
    [
      "Full Name",
      "Specialty",
      "Job Title",
      "Company",
      "Location",
      "Education",
      "Phone",
      "Email",
    ],
    ...rows,
  ];
  const date = new Date().toISOString().slice(0, 10);
  writeSpreadsheetFile(`teachers-${date}.xlsx`, "Teachers", worksheetRows);
}