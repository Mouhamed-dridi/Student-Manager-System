import { writeSpreadsheetFile } from "@/lib/spreadsheet";
import type { Student } from "./StudentForm";

export function exportStudents(students: Student[]): void {
  if (students.length === 0) return;
  const rows = students.map((s) => [
    s.fullName,
    s.program,
    s.training,
    s.phone,
    s.email,
    s.location ?? "",
    s.education ?? "",
    s.age ?? "",
    s.engagement ?? "",
  ]);
  const worksheetRows = [
    [
      "Full Name",
      "Program",
      "Training",
      "Phone",
      "Email",
      "Location",
      "Education",
      "Age",
      "Engagement",
    ],
    ...rows,
  ];
  const date = new Date().toISOString().slice(0, 10);
  writeSpreadsheetFile(`students-${date}.xlsx`, "Students", worksheetRows);
}