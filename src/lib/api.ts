import { supabase } from "@/lib/supabase";
import { isAuthMode, isMissingSchemaError } from "@/lib/auth";
import { getRole } from "@/lib/session";
import { INVALID_LICENSE_KEY_MESSAGE } from "@/lib/license";
import { setTheme } from "@/lib/theme";
import { bucketForMaterial, COURSE_COVERS_BUCKET } from "@/lib/courseBuckets";
import {
  normalizeCourseName,
  subjectAliasKey,
  subjectNamesMatch,
} from "@/lib/courseDisplay";
import type { Student } from "@/pages/students/StudentForm";
import type { Teacher } from "@/pages/teachers/TeacherForm";
import {
  PLAN_LABELS,
  formatPaymentMethod,
  paymentPeriodLabel,
  type Payment,
} from "@/pages/pay/paymentTypes";
import type { Publication } from "@/pages/publications/publicationTypes";
import type { CourseMaterial, TeacherCourseRecord } from "@/lib/trainings";
export type { CourseMaterial, TeacherCourseRecord };
import type { ExamRecord, GradeRecord } from "@/pages/teacher-portal/exams";
import {
  isPlanningSessionType,
  planningCategoryFor,
} from "@/pages/teacher-portal/planning";
import type { PlanningRecord } from "@/pages/teacher-portal/planning";

// Every Supabase call in the app goes through this module. Rows use
// snake_case column names; mappers convert to/from the camelCase shapes
// the UI already uses, so components keep working unchanged.

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "Could not reach the database. Check your connection and try again.";
}

const DEFAULT_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 8000;

/**
 * Budget for a Storage upload. The 15 s query timeout is far too short for a
 * byte transfer: a 1 MB course file measures ~20-25 s on a slow uplink, so any
 * real PDF/video was rejected mid-upload with the generic "request timed out"
 * message before `courses` was ever written. Still bounded, so a dead
 * connection surfaces instead of hanging forever.
 */
const UPLOAD_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * Guarantees a query settles even when the underlying Supabase fetch stalls
 * (a request can hang indefinitely if the network silently drops). On
 * timeout the promise rejects instead of freezing a page on Loading.
 */
function withTimeout<T>(
  promise: PromiseLike<T>,
  ms = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The request timed out. Please try again.")),
      ms,
    );
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function rows<T>(
  table: string,
  query?: {
    eq?: Record<string, string>;
    order?: { column: string; ascending?: boolean };
  },
  select = "*",
): Promise<T[]> {
  let builder = supabase.from(table).select(select);
  for (const [column, value] of Object.entries(query?.eq ?? {})) {
    builder = builder.eq(column, value);
  }
  if (query?.order) {
    builder = builder.order(query.order.column, {
      ascending: query.order.ascending ?? true,
    });
  }
  const { data, error } = await withTimeout(builder);
  if (error) throw new Error(error.message);
  return (data ?? []) as T[];
}

// ---------------------------------------------------------------- programs

interface ProgramRow {
  id: string;
  code: string;
  name: string;
}

interface TrainingRow {
  id: string;
  name: string;
  program_id: string;
}

export async function listPrograms(): Promise<ProgramRow[]> {
  return rows<ProgramRow>("programs", { order: { column: "code" } });
}

export async function listTrainings(
  programId?: string,
): Promise<TrainingRow[]> {
  return rows<TrainingRow>(
    "trainings",
    programId ? { eq: { program_id: programId } } : undefined,
  );
}

/** Postgres uuid shape. Values that fail this must be sent as NULL: PostgREST
 *  rejects the whole write with 22P02 otherwise. */
function isUuid(value: string | null | undefined): value is string {
  return (
    typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.trim())
  );
}

async function resolveProgramTrainingIds(
  programCode: string,
  trainingName: string,
): Promise<{ programId: string; trainingId: string }> {
  const program = (
    await withTimeout(
      supabase.from("programs").select("id").eq("code", programCode).maybeSingle(),
    )
  ).data;
  const training = (
    await withTimeout(
      supabase.from("trainings").select("id").eq("name", trainingName).maybeSingle(),
    )
  ).data;
  return {
    programId: program?.id ?? "",
    trainingId: training?.id ?? "",
  };
}

// ---------------------------------------------------------------- branches
//
// A branch is the class record behind one training: `branches` holds the level
// (CAP/BTP/BTS), the display name and the mirrored training id, while
// `branch_materials` is that class's module list with ONE teacher per material
// — which is how a class is staffed by several teachers at once.
//
// Both tables are optional schema (supabase/branches-materials-migration.sql):
// reads degrade to empty lists before it is applied, and writes throw the
// actionable message below instead of a raw PostgREST error.

export type BranchLevel = "CAP" | "BTP" | "BTS";

export interface BranchRecord {
  id: string;
  /** The training this class mirrors: planning and students scope by it. */
  trainingId: string;
  name: string;
  level: BranchLevel | "";
  programId: string;
  programCode: string;
}

export interface BranchMaterialRecord {
  id: string;
  branchId: string;
  name: string;
  description: string;
  teacherId: string | null;
  teacherName: string;
}

export interface BranchMaterialInput {
  /** Omitted when the material is new. */
  id?: string;
  branchId: string;
  name: string;
  description: string;
  teacherId: string | null;
}

const BRANCHES_MISSING =
  "The branches tables are missing. Run supabase/branches-materials-migration.sql in the Supabase SQL Editor, then reload.";

interface BranchRow {
  id: string;
  level: string | null;
  name: string;
  training_id: string | null;
  trainings: {
    id: string;
    name: string;
    program_id: string | null;
    programs: { code: string } | null;
  } | null;
}

interface BranchMaterialRow {
  id: string;
  branch_id: string;
  name: string;
  description: string | null;
  teacher_id: string | null;
  teachers: { id: string; full_name: string } | null;
}

const BRANCH_SELECT =
  "id,level,name,training_id,trainings(id,name,program_id,programs(code))";
const BRANCH_MATERIAL_SELECT =
  "id,branch_id,name,description,teacher_id,teachers(id,full_name)";

function branchLevelOf(
  raw: string | null | undefined,
  fallback = "",
): BranchLevel | "" {
  const value = (raw || fallback).trim().toUpperCase();
  return value === "CAP" || value === "BTP" || value === "BTS" ? value : "";
}

function branchFromRow(row: BranchRow): BranchRecord {
  const programCode = row.trainings?.programs?.code ?? "";
  const level = branchLevelOf(row.level, programCode);
  return {
    id: row.id,
    trainingId: row.training_id ?? "",
    name: row.name,
    level,
    programId: row.trainings?.program_id ?? "",
    programCode: programCode || level,
  };
}

function branchMaterialFromRow(row: BranchMaterialRow): BranchMaterialRecord {
  return {
    id: row.id,
    branchId: row.branch_id,
    name: row.name,
    description: row.description ?? "",
    teacherId: row.teacher_id ?? null,
    teacherName: row.teachers?.full_name ?? "",
  };
}

let branchesSchemaPromise: Promise<boolean> | null = null;

/**
 * True when the live database has both branches tables. Probed once per app
 * load; module-private on purpose (see AGENTS.md) so components go through the
 * guarded functions below instead of checking the flag themselves.
 */
async function hasBranchesSchema(): Promise<boolean> {
  if (!branchesSchemaPromise) {
    branchesSchemaPromise = Promise.all([
      hasColumn("branches", "id"),
      hasColumn("branch_materials", "id"),
    ])
      .then((flags) => flags.every(Boolean))
      .catch(() => false);
  }
  return branchesSchemaPromise;
}

/** Every branch, alphabetically by class name. Empty before the migration. */
export async function listBranches(): Promise<BranchRecord[]> {
  if (!(await hasBranchesSchema())) return [];
  const { data, error } = await withTimeout(
    supabase.from("branches").select(BRANCH_SELECT).order("name"),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as BranchRow[]).map(branchFromRow);
}

/** The module list of one branch (all branches when `branchId` is omitted). */
export async function listBranchMaterials(
  branchId?: string,
): Promise<BranchMaterialRecord[]> {
  if (!(await hasBranchesSchema())) return [];
  let builder = supabase.from("branch_materials").select(BRANCH_MATERIAL_SELECT);
  if (branchId) builder = builder.eq("branch_id", branchId);
  const { data, error } = await withTimeout(builder.order("name"));
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as BranchMaterialRow[]).map(
    branchMaterialFromRow,
  );
}

/** Inserts a material, or updates the one named by `input.id`. */
export async function saveBranchMaterial(
  input: BranchMaterialInput,
): Promise<BranchMaterialRecord> {
  if (!(await hasBranchesSchema())) throw new Error(BRANCHES_MISSING);
  const fields = {
    name: input.name.trim(),
    description: input.description.trim() || null,
    teacher_id: input.teacherId,
  };
  const { data, error } = await withTimeout(
    input.id
      ? supabase
          .from("branch_materials")
          .update(fields)
          .eq("id", input.id)
          .select(BRANCH_MATERIAL_SELECT)
          .single()
      : supabase
          .from("branch_materials")
          .insert({ ...fields, branch_id: input.branchId })
          .select(BRANCH_MATERIAL_SELECT)
          .single(),
  );
  if (error) throw new Error(error.message);
  return branchMaterialFromRow(data as unknown as BranchMaterialRow);
}

/**
 * Assigns (or clears, with `null`) the teacher of one material. Writes only
 * `teacher_id`, so an inline change can never clobber a concurrent name or
 * description edit.
 */
export async function assignBranchMaterialTeacher(
  id: string,
  teacherId: string | null,
): Promise<void> {
  if (!(await hasBranchesSchema())) throw new Error(BRANCHES_MISSING);
  const { error } = await withTimeout(
    supabase.from("branch_materials").update({ teacher_id: teacherId }).eq("id", id),
  );
  if (error) throw new Error(error.message);
}

export async function deleteBranchMaterial(id: string): Promise<void> {
  if (!(await hasBranchesSchema())) throw new Error(BRANCHES_MISSING);
  const { error } = await withTimeout(
    supabase.from("branch_materials").delete().eq("id", id),
  );
  if (error) throw new Error(error.message);
}

// ---------------------------------------------------------------- students

interface StudentRow {
  id: string;
  full_name: string;
  program_id: string | null;
  training_id: string | null;
  programs: { code: string } | null;
  trainings: { name: string; program_id: string } | null;
  phone: string;
  email: string;
  location: string | null;
  education: string | null;
  age: number | null;
  engagement: string | null;
  facebook: string | null;
  instagram: string | null;
  whatsapp: string | null;
  github: string | null;
  linkedin: string | null;
  password: string | null;
  blocked: boolean | null;
  is_deleted?: boolean;
  deleted_at?: string | null;
}

function studentFromRow(row: StudentRow): Student {
  return {
    id: row.id,
    fullName: row.full_name,
    program: (row.programs?.code ?? "") as Student["program"],
    training: row.trainings?.name ?? "",
    programId: row.program_id ?? undefined,
    trainingId: row.training_id ?? undefined,
    phone: row.phone ?? "",
    email: row.email ?? "",
    location: row.location ?? undefined,
    education: row.education ?? undefined,
    age: row.age ?? undefined,
    engagement: row.engagement ?? undefined,
    facebook: row.facebook ?? undefined,
    instagram: row.instagram ?? undefined,
    whatsapp: row.whatsapp ?? undefined,
    github: row.github ?? undefined,
    linkedin: row.linkedin ?? undefined,
    password: row.password ?? undefined,
    blocked: row.blocked === true ? true : undefined,
  };
}

async function studentToRow(student: Student) {
  const { programId, trainingId } = await resolveProgramTrainingIds(
    student.program,
    student.training,
  );
  return {
    id: student.id,
    full_name: student.fullName,
    program_id: programId || null,
    training_id: trainingId || null,
    phone: student.phone,
    email: student.email,
    location: student.location ?? null,
    education: student.education ?? null,
    age: student.age ?? null,
    engagement: student.engagement ?? null,
    facebook: student.facebook ?? null,
    instagram: student.instagram ?? null,
    whatsapp: student.whatsapp ?? null,
    github: student.github ?? null,
    linkedin: student.linkedin ?? null,
    password: student.password ?? null,
    blocked: student.blocked === true,
  };
}

// Explicit column list: `select *` would ship the plaintext password (and the
// optional auth_user_id) to every browser. Only the columns the app renders are
// requested, and the two optional trash columns are appended after probing.
const STUDENT_COLUMNS = [
  "id",
  "full_name",
  "program_id",
  "training_id",
  "phone",
  "email",
  "location",
  "education",
  "age",
  "engagement",
  "facebook",
  "instagram",
  "whatsapp",
  "github",
  "linkedin",
  "blocked",
];

function studentSelect(capabilities: TrashCapabilities): string {
  const columns = [...STUDENT_COLUMNS];
  if (capabilities.students) columns.push("is_deleted", "deleted_at");
  return `${columns.join(",")}, programs(code), trainings(name, program_id)`;
}

export async function listStudents(): Promise<Student[]> {
  const capabilities = await generalTrashCapabilities();
  const select = studentSelect(capabilities);
  const { data, error } = capabilities.students
    ? await withTimeout(
        supabase
          .from("students")
          .select(select)
          .or("is_deleted.is.false,is_deleted.is.null"),
      )
    : await withTimeout(supabase.from("students").select(select));
  if (error) throw new Error(error.message);
  let students = (data ?? []).map((row) => studentFromRow(row as unknown as StudentRow));
  if (!capabilities.students) {
    students = students.filter(
      (s) => !localGeneralTrashDeletedAt.has(generalTrashKey("students", s.id)),
    );
  }
  return students;
}

/**
 * Students of one class, for the Branches class file. Same row mapper as
 * `listStudents()`, but scoped server-side to the branch's training so opening
 * one class never downloads the whole students table.
 */
export async function listStudentsForTraining(
  trainingId: string,
): Promise<Student[]> {
  if (!trainingId) return [];
  const capabilities = await generalTrashCapabilities();
  let builder = supabase
    .from("students")
    .select(studentSelect(capabilities))
    .eq("training_id", trainingId);
  if (capabilities.students) {
    builder = builder.or("is_deleted.is.false,is_deleted.is.null");
  }
  const { data, error } = await withTimeout(builder);
  if (error) throw new Error(error.message);
  const students = (data ?? []).map((row) => studentFromRow(row as unknown as StudentRow));
  return capabilities.students
    ? students
    : students.filter(
        (s) => !localGeneralTrashDeletedAt.has(generalTrashKey("students", s.id)),
      );
}

/**
 * Enrolment count per training, used by the Branches grid.
 *
 * The grid only prints a number, so it must not read the students table: a
 * plain `select training_id` would be truncated by PostgREST's row limit on a
 * large center anyway. One exact HEAD count per class keeps the answer correct
 * and sends no rows at all.
 */
export async function countStudentsForTrainings(
  trainingIds: string[],
): Promise<Map<string, number>> {
  const ids = [...new Set(trainingIds.filter(Boolean))];
  const counts = new Map<string, number>();
  if (ids.length === 0) return counts;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.students) {
    // Legacy schema without the soft-delete columns: a per-class count cannot
    // exclude locally trashed rows, so count the filtered list instead.
    for (const student of await listStudents()) {
      if (!student.trainingId) continue;
      counts.set(
        student.trainingId,
        (counts.get(student.trainingId) ?? 0) + 1,
      );
    }
    return counts;
  }
  await Promise.all(
    ids.map(async (trainingId) => {
      const { count, error } = await withTimeout(
        supabase
          .from("students")
          .select("id", { count: "exact", head: true })
          .eq("training_id", trainingId)
          .or("is_deleted.is.false,is_deleted.is.null"),
      );
      if (error) throw new Error(error.message);
      counts.set(trainingId, count ?? 0);
    }),
  );
  return counts;
}

export async function getStudentById(id: string): Promise<Student | null> {
  const capabilities = await generalTrashCapabilities();
  const { data, error } = await withTimeout(
    supabase
      .from("students")
      .select(studentSelect(capabilities))
      .eq("id", id)
      .maybeSingle(),
  );
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as unknown as StudentRow;
  if (row.is_deleted === true) return null;
  return studentFromRow(row);
}

/** Inserts a student; login fields are included when present. */
export async function insertStudent(student: Student): Promise<Student> {
  const row = await studentToRow(student);
  const capabilities = await generalTrashCapabilities();
  const { data, error } = await withTimeout(
    supabase
      .from("students")
      .insert(row)
      .select(studentSelect(capabilities))
      .single(),
  );
  if (error) throw new Error(error.message);
  return studentFromRow(data as unknown as StudentRow);
}

/** Bulk insert used by the Excel import flow. */
export async function insertStudents(students: Student[]): Promise<void> {
  if (students.length === 0) return;
  const mapped = await Promise.all(students.map(studentToRow));
  const { error } = await withTimeout(supabase.from("students").insert(mapped));
  if (error) throw new Error(error.message);
}

export interface StudentsImportSummary {
  added: number;
  updated: number;
  skipped: number;
}

/**
 * Excel-import writer with duplicate-email handling. Emails already present
 * in `existing` are UPDATEd in place (profile fields only — login data is
 * preserved); brand-new emails are INSERTed. Within-file duplicate rows are
 * collapsed (last row wins) and counted as skipped. As a safety net against
 * two operators importing the same email at the same time, the insert batch
 * retries row-by-row and counts late unique collisions as skipped instead of
 * throwing an unhandled constraint error.
 */
export async function importStudentRecords(
  students: Student[],
  existing: Student[],
): Promise<StudentsImportSummary> {
  if (students.length === 0) return { added: 0, updated: 0, skipped: 0 };

  const existingByEmail = new Map<string, Student>();
  for (const s of existing) {
    const key = s.email.trim().toLowerCase();
    if (key && !existingByEmail.has(key)) existingByEmail.set(key, s);
  }

  const byEmail = new Map<string, Student>();
  let skipped = 0;
  for (const s of students) {
    const key = s.email.trim().toLowerCase();
    if (!key) {
      skipped += 1;
      continue;
    }
    if (byEmail.has(key)) skipped += 1;
    byEmail.set(key, s);
  }

  let updated = 0;
  const fresh: Student[] = [];
  for (const [key, s] of byEmail) {
    const current = existingByEmail.get(key);
    if (current) {
      await updateStudentProfile(current.id, s);
      updated += 1;
    } else {
      fresh.push(s);
    }
  }

  let added = fresh.length;
  if (fresh.length > 0) {
    try {
      await insertStudents(fresh);
    } catch {
      // Uniqueness race — a matching record appeared between the page load
      // and this import. Try each row alone and skip genuine duplicate-key
      // collisions so the import never crashes.
      added = 0;
      for (const s of fresh) {
        try {
          await insertStudent(s);
          added += 1;
        } catch (err) {
          if (
            err instanceof Error &&
            err.message.includes("duplicate key value")
          ) {
            skipped += 1;
          } else {
            throw err;
          }
        }
      }
    }
  }

  return { added, updated, skipped };
}

/**
 * Updates only the profile fields the Add/Edit form owns. Login data
 * (password/blocked) is intentionally left untouched on edits.
 *
 * `preserveClass` skips `program_id`/`training_id`: the student portal's
 * Settings page edits the profile but must not touch class assignment, and the
 * `guard_people_update` trigger in 0003 rejects that column from a non-operator.
 */
export async function updateStudentProfile(
  id: string,
  profile: Pick<
    Student,
    | "fullName"
    | "program"
    | "training"
    | "phone"
    | "email"
    | "location"
    | "education"
    | "age"
    | "engagement"
    | "facebook"
    | "instagram"
    | "whatsapp"
    | "github"
    | "linkedin"
    | "blocked"
  >,
  options: { preserveClass?: boolean } = {},
): Promise<void> {
  const classColumns = options.preserveClass
    ? {}
    : await resolveProgramTrainingIds(profile.program, profile.training).then(
        ({ programId, trainingId }) => ({
          program_id: programId || null,
          training_id: trainingId || null,
        }),
      );
  const { error } = await withTimeout(
    supabase
      .from("students")
      .update({
        full_name: profile.fullName,
        ...classColumns,
        phone: profile.phone,
        email: profile.email,
        location: profile.location ?? null,
        education: profile.education ?? null,
        age: profile.age ?? null,
        engagement: profile.engagement ?? null,
        // Social links the student edits in the student portal's Settings page.
        // An empty input is stored as NULL so a cleared link is really removed.
        facebook: profile.facebook ?? null,
        instagram: profile.instagram ?? null,
        whatsapp: profile.whatsapp ?? null,
        github: profile.github ?? null,
        linkedin: profile.linkedin ?? null,
        // Only written when the caller passes it: login state (blocked) is
        // managed from the Accounts page, and older callers never send it.
        ...(profile.blocked !== undefined ? { blocked: profile.blocked } : {}),
      })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

/** Permanent delete: destroys rows immediately (used by the Trash page). */
export async function hardDeleteStudents(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await withTimeout(
    supabase.from("students").delete().in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Soft-deletes: moves rows to the general Trash when the columns exist. */
export async function softDeleteStudents(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.students) {
    const now = new Date().toISOString();
    for (const id of ids)
      localGeneralTrashDeletedAt.set(generalTrashKey("students", id), now);
    return;
  }
  const now = new Date().toISOString();
  const { error } = await withTimeout(
    supabase
      .from("students")
      .update({ is_deleted: true, deleted_at: now })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Restores soft-deleted students back to the active list. */
export async function restoreStudents(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.students) {
    for (const id of ids)
      localGeneralTrashDeletedAt.delete(generalTrashKey("students", id));
    return;
  }
  const { error } = await withTimeout(
    supabase
      .from("students")
      .update({ is_deleted: false, deleted_at: null })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

// Lightweight shape used by User Management: only the columns it needs, and
// never the plaintext password. `hasAccount` is a boolean derived on the server
// by `list_accounts()` (see supabase/operators-auth-migration.sql).
export interface AccountInfo {
  id: string;
  fullName: string;
  email: string;
  /** True when a login exists (legacy password or linked auth user). */
  hasAccount: boolean;
  blocked?: boolean;
  program: string;
  training: string;
  specialty?: string;
}

interface AccountDirectoryRow {
  id: string;
  full_name: string | null;
  email: string | null;
  blocked: boolean | null;
  has_account: boolean | null;
  program: string | null;
  training: string | null;
  specialty: string | null;
}

// `null` = not tried yet, `false` = the function is missing (fall back to a
// password-free table select). Probed by calling it once per session.
let accountDirectoryAvailable: boolean | null = null;

async function fetchAccountDirectory(
  kind: AccountKind,
): Promise<AccountInfo[] | null> {
  if (accountDirectoryAvailable === false) return null;
  const { data, error } = await withTimeout(
    supabase.rpc("list_accounts", { p_kind: kind }),
    PROBE_TIMEOUT_MS,
  );
  if (error) {
    accountDirectoryAvailable = false;
    return null;
  }
  accountDirectoryAvailable = true;
  return ((data ?? []) as AccountDirectoryRow[]).map((row) => ({
    id: row.id,
    fullName: row.full_name ?? "",
    email: row.email ?? "",
    hasAccount: row.has_account === true,
    blocked: row.blocked === true,
    program: (row.program ?? "") as Student["program"],
    training: row.training ?? "",
    specialty: row.specialty ?? "",
  }));
}

export async function listStudentAccounts(): Promise<AccountInfo[]> {
  const directory = await fetchAccountDirectory("students");
  if (directory) return directory;

  // Fallback for databases that have not run operators-auth-migration.sql:
  // same rows, no password column, and no way to tell an account from a person
  // row — so every row is shown (the page can still block/reset by id).
  const capabilities = await generalTrashCapabilities();
  const builder = capabilities.students
    ? supabase
        .from("students")
        .select("id, full_name, email, blocked, programs(code), trainings(name)")
        .or("is_deleted.is.false,is_deleted.is.null")
    : supabase
        .from("students")
        .select("id, full_name, email, blocked, programs(code), trainings(name)");
  const { data, error } = await withTimeout(builder);
  if (error) throw new Error(error.message);
  let accounts = (data ?? []).map((r: Record<string, unknown>) => ({
    id: r.id as string,
    fullName: (r.full_name as string) ?? "",
    email: (r.email as string | null) ?? "",
    hasAccount: true,
    blocked: r.blocked === true,
    program: ((r.programs as { code: string } | null)?.code ?? "") as Student["program"],
    training: (r.trainings as { name: string } | null)?.name ?? "",
  }));
  if (!capabilities.students) {
    accounts = accounts.filter(
      (a) => !localGeneralTrashDeletedAt.has(generalTrashKey("students", a.id)),
    );
  }
  return accounts;
}

// ---------------------------------------------------------------- teachers

interface TeacherRow {
  id: string;
  full_name: string;
  specialty: string | null;
  phone: string;
  email: string;
  job_title: string | null;
  company: string | null;
  location: string | null;
  education: string | null;
  program: string | null;
  training: string | null;
  password: string | null;
  blocked: boolean | null;
  /** Optional mirror of `user_profiles.avatar_url` (teacher-avatar migration). */
  avatar_url?: string | null;
  is_deleted?: boolean;
  deleted_at?: string | null;
}

function teacherFromRow(row: TeacherRow): Teacher {
  return {
    id: row.id,
    fullName: row.full_name,
    specialty: row.specialty ?? "",
    phone: row.phone ?? "",
    email: row.email ?? "",
    program: (row.program ?? undefined) as Teacher["program"],
    training: row.training ?? undefined,
    jobTitle: row.job_title ?? undefined,
    company: row.company ?? undefined,
    location: row.location ?? undefined,
    education: row.education ?? undefined,
    password: row.password ?? undefined,
    blocked: row.blocked === true ? true : undefined,
    avatarUrl: row.avatar_url ?? undefined,
  };
}

async function teacherToRow(teacher: Teacher) {
  return {
    id: teacher.id,
    full_name: teacher.fullName,
    specialty: teacher.specialty ?? "",
    phone: teacher.phone,
    email: teacher.email,
    program: teacher.program ?? null,
    training: teacher.training ?? null,
    job_title: teacher.jobTitle ?? null,
    company: teacher.company ?? null,
    location: teacher.location ?? null,
    education: teacher.education ?? null,
    password: teacher.password ?? null,
    blocked: teacher.blocked === true,
  };
}

// Explicit column list (see STUDENT_COLUMNS): never ships the password column.
const TEACHER_COLUMNS = [
  "id",
  "full_name",
  "specialty",
  "phone",
  "email",
  "job_title",
  "company",
  "location",
  "education",
  "program",
  "training",
  "blocked",
];

async function teacherSelect(capabilities: TrashCapabilities): Promise<string> {
  const columns = [...TEACHER_COLUMNS];
  if (await hasTeacherAvatarColumn()) columns.push("avatar_url");
  if (capabilities.teachers) columns.push("is_deleted", "deleted_at");
  return columns.join(",");
}

export async function listTeachers(): Promise<Teacher[]> {
  const capabilities = await generalTrashCapabilities();
  const select = await teacherSelect(capabilities);
  const { data, error } = capabilities.teachers
    ? await withTimeout(
        supabase
          .from("teachers")
          .select(select)
          .or("is_deleted.is.false,is_deleted.is.null"),
      )
    : await withTimeout(supabase.from("teachers").select(select));
  if (error) throw new Error(error.message);
  let teachers = (data ?? []).map((row) => teacherFromRow(row as unknown as TeacherRow));
  if (!capabilities.teachers) {
    teachers = teachers.filter(
      (t) => !localGeneralTrashDeletedAt.has(generalTrashKey("teachers", t.id)),
    );
  }
  return teachers;
}

export async function getTeacherById(id: string): Promise<Teacher | null> {
  const capabilities = await generalTrashCapabilities();
  const { data, error } = await withTimeout(
    supabase
      .from("teachers")
      .select(await teacherSelect(capabilities))
      .eq("id", id)
      .maybeSingle(),
  );
  if (error) throw new Error(error.message);
  if (!data) return null;
  const row = data as unknown as TeacherRow;
  if (row.is_deleted === true) return null;
  return teacherFromRow(row);
}

export async function insertTeacher(teacher: Teacher): Promise<Teacher> {
  const row = await teacherToRow(teacher);
  const capabilities = await generalTrashCapabilities();
  const { data, error } = await withTimeout(
    supabase
      .from("teachers")
      .insert(row)
      .select(await teacherSelect(capabilities))
      .single(),
  );
  if (error) throw new Error(error.message);
  return teacherFromRow(data as unknown as TeacherRow);
}

/** Bulk insert used by the Excel import flow. */
export async function insertTeachers(teachers: Teacher[]): Promise<void> {
  if (teachers.length === 0) return;
  const mapped = await Promise.all(teachers.map(teacherToRow));
  const { error } = await withTimeout(supabase.from("teachers").insert(mapped));
  if (error) throw new Error(error.message);
}

export async function updateTeacherProfile(
  id: string,
  profile: Pick<
    Teacher,
    | "fullName"
    | "specialty"
    | "phone"
    | "email"
    | "jobTitle"
    | "company"
    | "location"
    | "education"
    | "program"
    | "training"
  > & {
    /**
     * Optional so the settings pages can edit profile fields without touching
     * the account flag; the operator's edit sheet is the caller that sets it.
     */
    blocked?: boolean;
  },
): Promise<void> {
  const { error } = await withTimeout(
    supabase
      .from("teachers")
      .update({
        full_name: profile.fullName,
        specialty: profile.specialty ?? "",
        phone: profile.phone,
        email: profile.email,
        job_title: profile.jobTitle ?? null,
        company: profile.company ?? null,
        location: profile.location ?? null,
        education: profile.education ?? null,
        program: profile.program ?? null,
        training: profile.training ?? null,
        ...(profile.blocked === undefined ? {} : { blocked: profile.blocked }),
      })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

/** Permanent delete: destroys rows immediately (used by the Trash page). */
export async function hardDeleteTeachers(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await withTimeout(
    supabase.from("teachers").delete().in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Soft-deletes: moves rows to the general Trash when the columns exist. */
export async function softDeleteTeachers(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.teachers) {
    const now = new Date().toISOString();
    for (const id of ids)
      localGeneralTrashDeletedAt.set(generalTrashKey("teachers", id), now);
    return;
  }
  const now = new Date().toISOString();
  const { error } = await withTimeout(
    supabase
      .from("teachers")
      .update({ is_deleted: true, deleted_at: now })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Restores soft-deleted teachers back to the active list. */
export async function restoreTeachers(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.teachers) {
    for (const id of ids)
      localGeneralTrashDeletedAt.delete(generalTrashKey("teachers", id));
    return;
  }
  const { error } = await withTimeout(
    supabase
      .from("teachers")
      .update({ is_deleted: false, deleted_at: null })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

export async function listTeacherAccounts(): Promise<AccountInfo[]> {
  const directory = await fetchAccountDirectory("teachers");
  if (directory) return directory;

  const capabilities = await generalTrashCapabilities();
  const builder = capabilities.teachers
    ? supabase
        .from("teachers")
        .select("id, full_name, email, blocked, specialty")
        .or("is_deleted.is.false,is_deleted.is.null")
    : supabase
        .from("teachers")
        .select("id, full_name, email, blocked, specialty");
  const { data, error } = await withTimeout(builder);
  if (error) throw new Error(error.message);
  let accounts = (data ?? []).map((r: Record<string, unknown>) => ({
    id: r.id as string,
    fullName: (r.full_name as string) ?? "",
    email: (r.email as string | null) ?? "",
    hasAccount: true,
    blocked: r.blocked === true,
    program: "",
    training: "",
    specialty: (r.specialty as string | null) ?? "",
  }));
  if (!capabilities.teachers) {
    accounts = accounts.filter(
      (a) => !localGeneralTrashDeletedAt.has(generalTrashKey("teachers", a.id)),
    );
  }
  return accounts;
}

// -------------------------------------------------------- login accounts

export type AccountKind = "students" | "teachers";

/**
 * Patches only the login columns of a student/teacher record. Passing
 * `null` clears a field (used when an account is deleted).
 */
export async function updateAccount(
  kind: AccountKind,
  id: string,
  patch: { password?: string | null; blocked?: boolean | null },
): Promise<void> {
  const payload: Record<string, string | boolean | null> = {};
  if (patch.password !== undefined) payload.password = patch.password;
  if (patch.blocked !== undefined) payload.blocked = patch.blocked;
  const { error } = await withTimeout(
    supabase.from(kind).update(payload).eq("id", id),
  );
  if (error) throw new Error(error.message);
}

export async function getBlocked(kind: AccountKind, id: string): Promise<boolean> {
  const { data, error } = await withTimeout(
    supabase.from(kind).select("blocked").eq("id", id).single(),
  );
  if (error) throw new Error(error.message);
  return (data as { blocked: boolean | null }).blocked === true;
}

// ------------------------------------------------------- legacy login (RPC)

export interface LegacyLoginResult {
  role: "teacher" | "student";
  personId: string;
  fullName: string;
  blocked: boolean;
  ambiguous: boolean;
}

interface LegacyLoginRow {
  id: string;
  full_name: string | null;
  email: string | null;
  blocked: boolean | null;
  is_deleted: boolean | null;
}

/**
 * Direct-table fallback for databases that have not run
 * `supabase/operators-auth-migration.sql` yet (no `legacy_login()` RPC).
 * Mirrors the RPC rules — teacher before student, email before display name,
 * case-insensitive, ambiguity reported — while still only asking PostgREST for
 * rows whose password matches, so no password dump is downloaded.
 */
async function legacyLoginFromTables(
  identifier: string,
  password: string,
): Promise<LegacyLoginResult | null> {
  const ident = identifier.trim().toLowerCase();
  if (!ident || !password) return null;

  const [teachersResult, studentsResult] = await Promise.all([
    withTimeout(
      supabase
        .from("teachers")
        .select("id, full_name, email, blocked, is_deleted")
        .eq("password", password),
    ),
    withTimeout(
      supabase
        .from("students")
        .select("id, full_name, email, blocked, is_deleted")
        .eq("password", password),
    ),
  ]);
  if (teachersResult.error) throw new Error(teachersResult.error.message);
  if (studentsResult.error) throw new Error(studentsResult.error.message);

  const teachers = ((teachersResult.data ?? []) as LegacyLoginRow[]).filter(
    (row) => row.is_deleted !== true,
  );
  const students = ((studentsResult.data ?? []) as LegacyLoginRow[]).filter(
    (row) => row.is_deleted !== true,
  );

  const match = (
    kind: "teacher" | "student",
    row: LegacyLoginRow,
    ambiguous = false,
  ): LegacyLoginResult => ({
    role: kind,
    personId: row.id,
    fullName: row.full_name ?? "",
    blocked: row.blocked === true,
    ambiguous,
  });

  const byEmail = (rows: LegacyLoginRow[]) =>
    rows.find(
      (row) => (row.email ?? "").trim().toLowerCase() === ident,
    );
  const byName = (rows: LegacyLoginRow[]) =>
    rows.filter(
      (row) => (row.full_name ?? "").trim().toLowerCase() === ident,
    );

  const teacherEmail = byEmail(teachers);
  if (teacherEmail) return match("teacher", teacherEmail);

  const teacherNames = byName(teachers);
  if (teacherNames.length > 0) {
    return match("teacher", teacherNames[0], teacherNames.length > 1);
  }

  const studentEmail = byEmail(students);
  if (studentEmail) return match("student", studentEmail);

  const studentNames = byName(students);
  if (studentNames.length > 0) {
    return match("student", studentNames[0], studentNames.length > 1);
  }

  return null;
}

/**
 * Server-side password check for the legacy (cookie) login. Replaces the old
 * `listTeachers()` + `listStudents()` download so passwords never reach the
 * browser. Returns null when the identifier/password pair matches nothing.
 */
export async function legacyLogin(
  identifier: string,
  password: string,
): Promise<LegacyLoginResult | null> {
  const { data, error } = await withTimeout(
    supabase.rpc("legacy_login", {
      p_identifier: identifier,
      p_password: password,
    }),
  );
  if (error) {
    if (isMissingSchemaError(error)) {
      return legacyLoginFromTables(identifier, password);
    }
    throw new Error(error.message);
  }
  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        role: "teacher" | "student";
        person_id: string;
        full_name: string | null;
        blocked: boolean | null;
        ambiguous: boolean | null;
      }
    | null
    | undefined;
  if (!row) return null;
  return {
    role: row.role,
    personId: row.person_id,
    fullName: row.full_name ?? "",
    blocked: row.blocked === true,
    ambiguous: row.ambiguous === true,
  };
}

// -------------------------------------------------------------- operators

export interface OperatorRecord {
  id: string;
  fullName: string;
  email: string;
  role: "admin" | "operator";
  blocked: boolean;
  authUserId?: string;
  createdAt?: string;
}

interface OperatorRow {
  id: string;
  full_name: string;
  email: string;
  role: string;
  blocked: boolean | null;
  auth_user_id: string | null;
  created_at?: string | null;
}

const OPERATOR_SELECT =
  "id, full_name, email, role, blocked, auth_user_id, created_at";

const OPERATORS_MISSING =
  "The operators table is missing. Run supabase/operators-auth-migration.sql in the Supabase SQL Editor, then reload.";

let operatorsTablePromise: Promise<boolean> | null = null;

/** True when the live database has the `operators` table. */
export async function hasOperatorsTable(): Promise<boolean> {
  if (!operatorsTablePromise) {
    operatorsTablePromise = withTimeout(
      supabase.from("operators").select("id").limit(1),
      PROBE_TIMEOUT_MS,
    )
      .then(({ error }) => !error)
      .catch(() => false);
  }
  return operatorsTablePromise;
}

function operatorFromRow(row: OperatorRow): OperatorRecord {
  return {
    id: row.id,
    fullName: row.full_name ?? "",
    email: row.email ?? "",
    role: row.role === "admin" ? "admin" : "operator",
    blocked: row.blocked === true,
    authUserId: row.auth_user_id ?? undefined,
    createdAt: row.created_at ?? undefined,
  };
}

/** Every operator, alphabetically. Empty before the migration runs. */
export async function listOperators(): Promise<OperatorRecord[]> {
  if (!(await hasOperatorsTable())) return [];
  const { data, error } = await withTimeout(
    supabase.from("operators").select(OPERATOR_SELECT).order("full_name"),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as OperatorRow[]).map(operatorFromRow);
}

export interface OperatorInput {
  id?: string;
  fullName: string;
  email: string;
  role: "admin" | "operator";
}

/**
 * Inserts an operator, or updates the one named by `input.id`. The matching
 * Supabase Auth user is created by hand (Dashboard -> Authentication -> Users);
 * `current_actor()` links it by email on first sign-in.
 */
export async function saveOperator(input: OperatorInput): Promise<OperatorRecord> {
  if (!(await hasOperatorsTable())) throw new Error(OPERATORS_MISSING);
  const fields = {
    full_name: input.fullName.trim(),
    email: input.email.trim().toLowerCase(),
    role: input.role,
  };
  const { data, error } = await withTimeout(
    input.id
      ? supabase
          .from("operators")
          .update(fields)
          .eq("id", input.id)
          .select(OPERATOR_SELECT)
          .single()
      : supabase.from("operators").insert(fields).select(OPERATOR_SELECT).single(),
  );
  if (error) throw new Error(error.message);
  return operatorFromRow(data as unknown as OperatorRow);
}

export async function setOperatorBlocked(
  id: string,
  blocked: boolean,
): Promise<void> {
  if (!(await hasOperatorsTable())) throw new Error(OPERATORS_MISSING);
  const { error } = await withTimeout(
    supabase.from("operators").update({ blocked }).eq("id", id),
  );
  if (error) throw new Error(error.message);
}

export async function deleteOperator(id: string): Promise<void> {
  if (!(await hasOperatorsTable())) throw new Error(OPERATORS_MISSING);
  const { error } = await withTimeout(
    supabase.from("operators").delete().eq("id", id),
  );
  if (error) throw new Error(error.message);
}


// ---------------------------------------------------------------- payments

interface PaymentRow {
  id: string;
  student_id: string;
  amount: number;
  plan_type: string;
  payment_date: string;
  status: string | null;
  /** Optional: added by supabase/payments-plan-migration.sql. */
  payment_method?: string | null;
  semester?: string | null;
  payment_month?: string | null;
  student_program?: string | null;
  is_deleted: boolean | null;
  deleted_at: string | null;
  edit_history: unknown;
  created_at: string | null;
}

function paymentFromRow(row: PaymentRow): Payment {
  return {
    id: row.id,
    studentId: row.student_id,
    amount: Number(row.amount),
    planType: row.plan_type as Payment["planType"],
    paymentMethod: (row.payment_method as Payment["paymentMethod"]) ?? undefined,
    semester: row.semester ?? undefined,
    paymentMonth: row.payment_month ?? undefined,
    studentProgram: row.student_program ?? undefined,
    paymentDate: row.payment_date,
    status: row.status ?? undefined,
    isDeleted: row.is_deleted === true,
    deletedAt: row.deleted_at ?? undefined,
    createdAt: row.created_at ?? undefined,
    studentName: "",
  };
}

/**
 * Payment column support is detected at runtime: some deployments of the
 * payments table omit the trash (is_deleted / deleted_at), history
 * (edit_history) and plan-detail (payment_method / semester / payment_month /
 * student_program) columns. When a column is missing the app degrades instead
 * of querying it (which PostgREST rejects with "column does not exist"):
 *  - active filtering falls back to "every row is active"
 *  - trash is tracked in memory for the current session only
 *  - edits are appended to an in-memory history log instead of the DB column
 *  - plan details are omitted from the payload; a write that needs them fails
 *    with the migration to run instead of silently dropping the values
 */
interface PaymentsCapabilities {
  supportsTrash: boolean;
  supportsHistory: boolean;
  /** payment_method / semester / payment_month / student_program. */
  supportsPlanDetails: boolean;
}

const PAYMENTS_PLAN_MISSING =
  'The payments table has no plan-detail columns (payment_method, semester, payment_month, student_program). Run supabase/payments-plan-migration.sql in the Supabase SQL Editor, reload the page, then try again.';

let paymentsCapabilitiesPromise: Promise<PaymentsCapabilities> | null = null;

function detectPaymentsCapabilities(): Promise<PaymentsCapabilities> {
  if (!paymentsCapabilitiesPromise) {
    paymentsCapabilitiesPromise = (async () => {
      const [
        hasIsDeleted,
        hasDeletedAt,
        hasEditHistory,
        hasPaymentMethod,
        hasSemester,
        hasPaymentMonth,
        hasStudentProgram,
      ] = await Promise.all([
        hasColumn("payments", "is_deleted"),
        hasColumn("payments", "deleted_at"),
        hasColumn("payments", "edit_history"),
        hasColumn("payments", "payment_method"),
        hasColumn("payments", "semester"),
        hasColumn("payments", "payment_month"),
        hasColumn("payments", "student_program"),
      ]);
      return {
        supportsTrash: hasIsDeleted && hasDeletedAt,
        supportsHistory: hasEditHistory,
        supportsPlanDetails:
          hasPaymentMethod &&
          hasSemester &&
          hasPaymentMonth &&
          hasStudentProgram,
      };
    })().catch(() => ({
      supportsTrash: false,
      supportsHistory: false,
      supportsPlanDetails: false,
    }));
  }
  return paymentsCapabilitiesPromise;
}

/** True when every plan-detail column from the migration is present. */
export async function paymentsSupportsPlanDetails(): Promise<boolean> {
  return (await detectPaymentsCapabilities()).supportsPlanDetails;
}

/** Any value that only the plan-detail columns can store. */
function hasPlanDetails(payment: Payment): boolean {
  return Boolean(
    payment.paymentMethod ||
      payment.semester ||
      payment.paymentMonth ||
      payment.studentProgram,
  );
}

/** The four optional columns, sent together so a plan switch clears the old period. */
function planDetailPayload(payment: Payment) {
  return {
    payment_method: payment.paymentMethod ?? null,
    semester: payment.semester ?? null,
    payment_month: payment.paymentMonth ?? null,
    student_program: payment.studentProgram ?? null,
  };
}

/** True when the payments table actually has is_deleted/deleted_at columns. */
export async function paymentsSupportsTrash(): Promise<boolean> {
  return (await detectPaymentsCapabilities()).supportsTrash;
}

/** True when the payments table actually has the edit_history jsonb column. */
export async function paymentsSupportsHistory(): Promise<boolean> {
  return (await detectPaymentsCapabilities()).supportsHistory;
}

/** In-memory fallbacks used ONLY when the matching DB columns are absent. */
const localTrashDeletedAt = new Map<string, string>();
const localEditHistory: PaymentHistoryItem[] = [];

/**
 * Columns `paymentFromRow()` reads. Explicit so a payment row never ships the
 * `edit_history` jsonb (one entry per edit, and it only ever grows): only
 * `listPaymentHistory()` selects that column, and it does so by itself.
 * The trash and plan-detail columns are appended only when the runtime probe
 * found them, so an older table is never asked for a missing column.
 */
const PAYMENT_COLUMNS = [
  "id",
  "student_id",
  "amount",
  "plan_type",
  "payment_date",
  "status",
  "created_at",
];

function paymentSelect(caps: PaymentsCapabilities): string {
  const columns = [...PAYMENT_COLUMNS];
  if (caps.supportsTrash) columns.push("is_deleted", "deleted_at");
  if (caps.supportsPlanDetails) {
    columns.push("payment_method", "semester", "payment_month", "student_program");
  }
  return columns.join(",");
}

/**
 * A select list assembled at runtime cannot be narrowed by the generated
 * PostgREST types (they only understand string literals), so the payload is
 * cast to the mapper's row shape once, here.
 */
function paymentRowsFrom(data: unknown): PaymentRow[] {
  return (data ?? []) as PaymentRow[];
}

/** Active payments only, newest first. */
export async function listPayments(): Promise<Payment[]> {
  const caps = await detectPaymentsCapabilities();
  const select = paymentSelect(caps);
  const { data, error } = caps.supportsTrash
    ? await withTimeout(
        supabase
          .from("payments")
          .select(select)
          .or("is_deleted.is.false,is_deleted.is.null")
          .order("created_at", { ascending: false }),
      )
    : await withTimeout(
        supabase
          .from("payments")
          .select(select)
          .order("created_at", { ascending: false }),
      );
  if (error) throw new Error(error.message);
  const rows = paymentRowsFrom(data).map(paymentFromRow);
  if (!caps.supportsTrash) {
    return rows.filter((p) => !localTrashDeletedAt.has(p.id));
  }
  return rows;
}

/**
 * One student's active payments, newest first, filtered in the database.
 *
 * The student portal and the student dashboard only ever show their own rows,
 * so they must not download every payment of the center and filter client-side.
 */
export async function listPaymentsForStudent(
  studentId: string,
): Promise<Payment[]> {
  if (!studentId) return [];
  const caps = await detectPaymentsCapabilities();
  let builder = supabase
    .from("payments")
    .select(paymentSelect(caps))
    .eq("student_id", studentId);
  if (caps.supportsTrash) {
    builder = builder.or("is_deleted.is.false,is_deleted.is.null");
  }
  const { data, error } = await withTimeout(
    builder.order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  const rows = paymentRowsFrom(data).map(paymentFromRow);
  return caps.supportsTrash
    ? rows
    : rows.filter((p) => !localTrashDeletedAt.has(p.id));
}

/** Payments in the Pay > Trash view, newest trash first. */
export async function listDeletedPayments(): Promise<Payment[]> {
  const caps = await detectPaymentsCapabilities();
  const select = paymentSelect(caps);
  if (caps.supportsTrash) {
    const { data, error } = await withTimeout(
      supabase
        .from("payments")
        .select(select)
        .eq("is_deleted", true)
        .order("deleted_at", { ascending: false }),
    );
    if (error) throw new Error(error.message);
    return paymentRowsFrom(data).map(paymentFromRow);
  }
  if (localTrashDeletedAt.size === 0) return [];
  const { data, error } = await withTimeout(
    supabase.from("payments").select(select),
  );
  if (error) throw new Error(error.message);
  return paymentRowsFrom(data)
    .map(paymentFromRow)
    .filter((p) => localTrashDeletedAt.has(p.id))
    .map((p) => ({
      ...p,
      isDeleted: true,
      deletedAt: localTrashDeletedAt.get(p.id),
    }));
}

export async function insertPayment(payment: Payment): Promise<Payment> {
  const caps = await detectPaymentsCapabilities();
  if (!caps.supportsPlanDetails && hasPlanDetails(payment)) {
    throw new Error(PAYMENTS_PLAN_MISSING);
  }
  const created = newHistoryEntry(
    "created",
    [],
    paymentSnapshot(payment),
  );
  if (!caps.supportsHistory) {
    localEditHistory.push({
      paymentId: payment.id,
      studentName: payment.studentName,
      entry: created,
    });
  }
  const { data, error } = await withTimeout(
    supabase
      .from("payments")
      .insert({
        id: payment.id,
        student_id: payment.studentId,
        amount: payment.amount,
        plan_type: payment.planType,
        payment_date: payment.paymentDate,
        // Payments are always recorded as paid; status is no longer chosen.
        status: payment.status ?? "paid",
        ...(caps.supportsPlanDetails ? planDetailPayload(payment) : {}),
        ...(caps.supportsHistory ? { edit_history: [created] } : {}),
      })
      .select()
      .single(),
  );
  if (error) throw new Error(error.message);
  return paymentFromRow(data as PaymentRow);
}

export async function insertPayments(payments: Payment[]): Promise<void> {
  if (payments.length === 0) return;
  const caps = await detectPaymentsCapabilities();
  if (!caps.supportsPlanDetails && payments.some(hasPlanDetails)) {
    throw new Error(PAYMENTS_PLAN_MISSING);
  }
  const createdEntries = new Map(
    payments.map((p) => [p.id, newHistoryEntry("created", [], paymentSnapshot(p))]),
  );
  if (!caps.supportsHistory) {
    for (const p of payments) {
      localEditHistory.push({
        paymentId: p.id,
        studentName: p.studentName,
        entry: createdEntries.get(p.id)!,
      });
    }
  }
  const { error } = await withTimeout(
    supabase
      .from("payments")
      .insert(
        payments.map((p) => ({
          id: p.id,
          student_id: p.studentId,
          amount: p.amount,
          plan_type: p.planType,
          payment_date: p.paymentDate,
          status: p.status ?? "paid",
          ...(caps.supportsPlanDetails ? planDetailPayload(p) : {}),
          ...(caps.supportsHistory
            ? { edit_history: [createdEntries.get(p.id)] }
            : {}),
        })),
      ),
  );
  if (error) throw new Error(error.message);
}

/** One field-level change, stored in display-ready form. */
export interface PaymentFieldChange {
  field: string;
  from: string;
  to: string;
}

/** What happened to the payment: created, edited or moved to the trash. */
export type PaymentHistoryAction = "created" | "updated" | "deleted";

/** One recorded action; entries are appended to payments.edit_history. */
export interface EditHistoryEntry {
  changedAt: string;
  changedBy: string;
  /** Entries written before actions were typed are all edits. */
  actionType?: PaymentHistoryAction;
  changes: PaymentFieldChange[];
  /** Key field values of a created/deleted payment (a snapshot). */
  details?: PaymentFieldChange[];
}

/** An edit-history entry paired with its payment, for the History page. */
export interface PaymentHistoryItem {
  paymentId: string;
  studentName: string;
  entry: EditHistoryEntry;
}

const PAYMENT_FIELD_COMPARATORS: {
  label: string;
  value: (p: Payment) => string;
}[] = [
  { label: "Student", value: (p) => p.studentName || "—" },
  { label: "Specialty", value: (p) => p.studentProgram || "—" },
  { label: "Amount", value: (p) => p.amount.toFixed(2) },
  { label: "Plan Type", value: (p) => PLAN_LABELS[p.planType] ?? p.planType },
  {
    label: "Semester / Month",
    value: (p) => paymentPeriodLabel(p),
  },
  { label: "Payment Method", value: (p) => formatPaymentMethod(p.paymentMethod) },
  { label: "Payment Date", value: (p) => p.paymentDate },
  {
    label: "Status",
    value: (p) =>
      p.status ? p.status.charAt(0).toUpperCase() + p.status.slice(1) : "—",
  },
];

/** Fields that differ between two payments, in display-ready form. */
function paymentDiffs(before: Payment, after: Payment): PaymentFieldChange[] {
  const changes: PaymentFieldChange[] = [];
  for (const { label, value } of PAYMENT_FIELD_COMPARATORS) {
    const from = value(before);
    const to = value(after);
    if (from !== to) changes.push({ field: label, from, to });
  }
  return changes;
}

/** The key details of a whole payment, used for created/deleted entries. */
function paymentSnapshot(payment: Payment): PaymentFieldChange[] {
  return PAYMENT_FIELD_COMPARATORS.filter(
    ({ label }) => label !== "Student",
  ).map(({ label, value }) => ({
    field: label,
    from: "",
    to: value(payment),
  }));
}

function newHistoryEntry(
  actionType: PaymentHistoryAction,
  changes: PaymentFieldChange[],
  details?: PaymentFieldChange[],
): EditHistoryEntry {
  return {
    changedAt: new Date().toISOString(),
    changedBy: getRole() ?? "operator",
    actionType,
    changes,
    ...(details ? { details } : {}),
  };
}

/** The stored edit_history array of one payment (empty when unreadable). */
async function readPaymentHistory(
  paymentId: string,
): Promise<EditHistoryEntry[]> {
  const { data: current } = await withTimeout(
    supabase
      .from("payments")
      .select("edit_history")
      .eq("id", paymentId)
      .maybeSingle(),
  );
  const raw = (current as { edit_history?: unknown } | null)?.edit_history;
  return Array.isArray(raw) ? (raw as EditHistoryEntry[]) : [];
}

/**
 * Where a new history entry goes: appended to edit_history when the column
 * exists, otherwise into the in-session log. Returns the update payload
 * fragment so the caller can fold it into its own update.
 */
async function paymentHistoryPayload(
  payment: Payment,
  entry: EditHistoryEntry,
  supportsHistory: boolean,
): Promise<Record<string, unknown>> {
  if (!supportsHistory) {
    localEditHistory.push({
      paymentId: payment.id,
      studentName: payment.studentName,
      entry,
    });
    return {};
  }
  const existing = await readPaymentHistory(payment.id);
  return { edit_history: [...existing, entry] };
}

/**
 * Updates the editable fields of an existing payment and appends one entry
 * describing the change to the payment's edit_history (jsonb) column when that
 * column exists. The actor is the cookie session role — the Pay module is
 * operator-only, so this is always "operator".
 */
export async function updatePayment(
  before: Payment,
  after: Payment,
): Promise<void> {
  const changes = paymentDiffs(before, after);
  const caps = await detectPaymentsCapabilities();
  if (!caps.supportsPlanDetails && hasPlanDetails(after)) {
    throw new Error(PAYMENTS_PLAN_MISSING);
  }
  const payload: Record<string, unknown> = {
    student_id: after.studentId,
    amount: after.amount,
    plan_type: after.planType,
    payment_date: after.paymentDate,
    status: after.status ?? "paid",
    ...(caps.supportsPlanDetails ? planDetailPayload(after) : {}),
    ...(await paymentHistoryPayload(
      after,
      newHistoryEntry("updated", changes),
      caps.supportsHistory,
    )),
  };
  const { error } = await withTimeout(
    supabase.from("payments").update(payload).eq("id", after.id),
  );
  if (error) throw new Error(error.message);
}

/**
 * Soft-deletes: flags the payment (is_deleted = true, deleted_at = NOW()) so
 * it appears in Pay > Trash instead of being destroyed. Without the flags the
 * delete is tracked in memory for the session only — no query against a
 * non-existent column is ever issued.
 */
export async function softDeletePayment(payment: Payment): Promise<void> {
  const caps = await detectPaymentsCapabilities();
  const history = await paymentHistoryPayload(
    payment,
    newHistoryEntry("deleted", [], paymentSnapshot(payment)),
    caps.supportsHistory,
  );
  if (!caps.supportsTrash) {
    localTrashDeletedAt.set(payment.id, new Date().toISOString());
    if (!caps.supportsHistory) return;
  }
  const { error } = await withTimeout(
    supabase
      .from("payments")
      .update({
        ...(caps.supportsTrash
          ? { is_deleted: true, deleted_at: new Date().toISOString() }
          : {}),
        ...history,
      })
      .eq("id", payment.id),
  );
  if (error) throw new Error(error.message);
}

/** Restores a trashed payment back to the active list. */
export async function restorePayment(payment: Payment): Promise<void> {
  const caps = await detectPaymentsCapabilities();
  const history = await paymentHistoryPayload(
    payment,
    newHistoryEntry("updated", [{ field: "Status", from: "Deleted", to: "Active" }]),
    caps.supportsHistory,
  );
  if (!caps.supportsTrash) {
    localTrashDeletedAt.delete(payment.id);
    if (!caps.supportsHistory) return;
  }
  const { error } = await withTimeout(
    supabase
      .from("payments")
      .update({
        ...(caps.supportsTrash ? { is_deleted: false, deleted_at: null } : {}),
        ...history,
      })
      .eq("id", payment.id),
  );
  if (error) throw new Error(error.message);
}

/**
 * Every recorded payment action (created / updated / deleted) across all
 * payments (incl. trashed), newest first. When the edit_history column is
 * missing this serves the in-memory log from this session instead of
 * querying it.
 */
export async function listPaymentHistory(): Promise<PaymentHistoryItem[]> {
  const caps = await detectPaymentsCapabilities();
  const items: PaymentHistoryItem[] = [...localEditHistory];
  if (caps.supportsHistory) {
    const { data, error } = await withTimeout(
      supabase.from("payments").select("id, student_id, edit_history"),
    );
    if (error) throw new Error(error.message);
    const students = await listStudents();
    const studentNameFor = new Map(students.map((s) => [s.id, s.fullName]));
    for (const row of data ?? []) {
      const history = Array.isArray(row.edit_history)
        ? (row.edit_history as EditHistoryEntry[])
        : [];
      for (const entry of history) {
        items.push({
          paymentId: row.id,
          studentName: studentNameFor.get(row.student_id) ?? "",
          entry: {
            ...entry,
            // Legacy entries predate actions; every one of them is an edit.
            actionType: entry.actionType ?? "updated",
            changes: Array.isArray(entry.changes) ? entry.changes : [],
          },
        });
      }
    }
  }
  items.sort((a, b) => b.entry.changedAt.localeCompare(a.entry.changedAt));
  return items;
}

// ---------------------------------------------------------- general trash
//
// Students, teachers and publications share one Trash page (Payments has its
// own). Like the payments trash, these tables are probed at runtime: if a
// table lacks is_deleted/deleted_at, no query references the missing columns
// and the in-memory map below tracks the session's deletions instead.

export interface TrashCapabilities {
  students: boolean;
  teachers: boolean;
  publications: boolean;
  attendance: boolean;
}

let generalTrashCapabilitiesPromise: Promise<TrashCapabilities> | null = null;

async function hasColumn(table: string, column: string): Promise<boolean> {
  const { error } = await withTimeout(
    supabase.from(table).select(column).limit(1),
    PROBE_TIMEOUT_MS,
  );
  return !error;
}

/** Probes which tables actually carry the is_deleted/deleted_at columns. */
export async function generalTrashCapabilities(): Promise<TrashCapabilities> {
  if (!generalTrashCapabilitiesPromise) {
    generalTrashCapabilitiesPromise = (async () => {
      const [students, teachers, publications, attendance] = await Promise.all([
        Promise.all([hasColumn("students", "is_deleted"), hasColumn("students", "deleted_at")]),
        Promise.all([hasColumn("teachers", "is_deleted"), hasColumn("teachers", "deleted_at")]),
        Promise.all([
          hasColumn("publications", "is_deleted"),
          hasColumn("publications", "deleted_at"),
        ]),
        Promise.all([
          hasColumn("attendance", "is_deleted"),
          hasColumn("attendance", "deleted_at"),
        ]),
      ]);
      const and = (flags: boolean[]) => flags.every(Boolean);
      return {
        students: and(students),
        teachers: and(teachers),
        publications: and(publications),
        attendance: and(attendance),
      };
    })().catch(() => ({
      students: false,
      teachers: false,
      publications: false,
      attendance: false,
    }));
  }
  return generalTrashCapabilitiesPromise;
}

/** In-memory fallback used ONLY when the matching DB columns are absent. */
const localGeneralTrashDeletedAt = new Map<string, string>();
const generalTrashKey = (table: string, id: string) => `${table}:${id}`;

/** One row in the general Trash page, built across all trashable tables. */
export interface TrashItem {
  table: "students" | "teachers" | "publications" | "attendance";
  id: string;
  name: string;
  detail: string;
  deletedAt: string | null;
  /** For attendance rows: the recorded absence target. */
  personType?: AttendanceTargetType;
}

/** Every soft-deleted row from the trashable tables, newest first. */
export async function listGeneralTrash(): Promise<{
  items: TrashItem[];
  capabilities: TrashCapabilities;
}> {
  const capabilities = await generalTrashCapabilities();
  const items: TrashItem[] = [];

  if (capabilities.students) {
    const { data, error } = await withTimeout(
      supabase
        .from("students")
        .select(studentSelect(capabilities))
        .eq("is_deleted", true)
        .order("deleted_at", { ascending: false }),
    );
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const s = studentFromRow(row as unknown as StudentRow);
      const raw = row as unknown as StudentRow;
      items.push({
        table: "students",
        id: s.id,
        name: s.fullName,
        detail: [s.program, s.training].filter(Boolean).join(" · ") || "—",
        deletedAt: raw.deleted_at ?? null,
      });
    }
  } else {
    for (const [key, deletedAt] of localGeneralTrashDeletedAt) {
      if (!key.startsWith("students:")) continue;
      const id = key.slice("students:".length);
      const s = await getStudentById(id);
      if (s)
        items.push({
          table: "students",
          id,
          name: s.fullName,
          detail: [s.program, s.training].filter(Boolean).join(" · ") || "—",
          deletedAt,
        });
    }
  }

  if (capabilities.teachers) {
    const { data, error } = await withTimeout(
      supabase
        .from("teachers")
        .select(await teacherSelect(capabilities))
        .eq("is_deleted", true)
        .order("deleted_at", { ascending: false }),
    );
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const t = teacherFromRow(row as unknown as TeacherRow);
      const raw = row as unknown as TeacherRow;
      items.push({
        table: "teachers",
        id: t.id,
        name: t.fullName,
        detail: t.specialty || "—",
        deletedAt: raw.deleted_at ?? null,
      });
    }
  } else {
    for (const [key, deletedAt] of localGeneralTrashDeletedAt) {
      if (!key.startsWith("teachers:")) continue;
      const id = key.slice("teachers:".length);
      const t = await getTeacherById(id);
      if (t)
        items.push({
          table: "teachers",
          id,
          name: t.fullName,
          detail: t.specialty || "—",
          deletedAt,
        });
    }
  }

  if (capabilities.publications) {
    const { data, error } = await withTimeout(
      supabase
        .from("publications")
        .select("*")
        .eq("is_deleted", true)
        .order("deleted_at", { ascending: false }),
    );
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const p = publicationFromRow(row as PublicationRow);
      const raw = row as { deleted_at?: string | null };
      items.push({
        table: "publications",
        id: p.id,
        name: p.title,
        detail: p.recipients.map((r) => r).join(", ") || "—",
        deletedAt: raw.deleted_at ?? null,
      });
    }
  } else {
    for (const [key, deletedAt] of localGeneralTrashDeletedAt) {
      if (!key.startsWith("publications:")) continue;
      const id = key.slice("publications:".length);
const p = (
      await withTimeout(
        supabase.from("publications").select("*").eq("id", id).maybeSingle(),
      )
    ).data as PublicationRow | null;
      if (p)
        items.push({
          table: "publications",
          id,
          name: p.title,
          detail: p.recipients?.join(", ") || "—",
          deletedAt,
        });
    }
  }

  if (capabilities.attendance) {
    const { data, error } = await withTimeout(
      supabase
        .from("attendance")
        .select("id, type, full_name, program, training, class_name, deleted_at")
        .eq("is_deleted", true)
        .order("deleted_at", { ascending: false }),
    );
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const a = row as {
        id: string;
        type: AttendanceTargetType;
        full_name: string;
        program: string | null;
        training: string | null;
        class_name: string | null;
        deleted_at?: string | null;
      };
      items.push({
        table: "attendance",
        id: a.id,
        name: a.full_name,
        detail:
          [a.program, a.training].filter(Boolean).join(" - ") ||
          a.class_name ||
          "—",
        personType: a.type,
        deletedAt: a.deleted_at ?? null,
      });
    }
  } else {
    for (const [key, deletedAt] of localGeneralTrashDeletedAt) {
      if (!key.startsWith("attendance:")) continue;
      const id = key.slice("attendance:".length);
      const a = (
        await withTimeout(
          supabase
            .from("attendance")
            .select("id, type, full_name, program, training, class_name")
            .eq("id", id)
            .maybeSingle(),
        )
      ).data as {
        id: string;
        type: AttendanceTargetType;
        full_name: string;
        program: string | null;
        training: string | null;
        class_name: string | null;
      } | null;
      if (a)
        items.push({
          table: "attendance",
          id,
          name: a.full_name,
          detail:
            [a.program, a.training].filter(Boolean).join(" - ") ||
            a.class_name ||
            "—",
          personType: a.type,
          deletedAt,
        });
    }
  }

  items.sort((a, b) => (b.deletedAt ?? "").localeCompare(a.deletedAt ?? ""));
  return { items, capabilities };
}

// -------------------------------------------------------------- attendance

/** What an absence is recorded against. */
export type AttendanceTargetType = "student" | "teacher" | "full_class";

export interface AttendanceRecord {
  id: string;
  type: AttendanceTargetType;
  fullName: string;
  className: string | null;
  program: string | null;
  training: string | null;
  date: string;
  /** Display window ("08:00 - 10:00"), rebuilt from time_from/time_to. */
  time: string | null;
  /** Absence window start/end (only once time_from/time_to exist). */
  timeFrom: string | null;
  timeTo: string | null;
  /** Target recorded by the Add Absence modal (falls back to `type`). */
  targetType: AttendanceTargetType;
  /** students.id / teachers.id for individual targets, null for a class. */
  userId: string | null;
  programTier: string | null;
  /** trainings.id for a full-class target. */
  trainingId: string | null;
  absenceDate: string | null;
  absenceTime: string | null;
}

interface AttendanceRow {
  id: string;
  type: AttendanceTargetType;
  full_name: string;
  class_name: string | null;
  program: string | null;
  training: string | null;
  date: string;
  time: string | null;
  // Optional: only present once supabase/absences-migration.sql has run.
  target_type?: string | null;
  user_id?: string | null;
  program_tier?: string | null;
  training_id?: string | null;
  absence_date?: string | null;
  absence_time?: string | null;
  time_from?: string | null;
  time_to?: string | null;
}

const ATTENDANCE_SELECT = "id, type, full_name, class_name, program, training, date, time";
const ATTENDANCE_TARGET_SELECT =
  "target_type, user_id, program_tier, training_id, absence_date, absence_time";
const ATTENDANCE_TIME_RANGE_SELECT = "time_from, time_to";

/**
 * Runtime probe for the three-target absence columns, used to keep reads
 * working on a database that has not run supabase/absences-migration.sql (a
 * select naming them would fail with 42703). Writes no longer consult it: see
 * attendanceToWriteRowsWithTargets(). Cached for the session like the other
 * schema probes.
 */
let attendanceTargetColumns: boolean | null = null;
async function hasAbsenceTargetColumns(): Promise<boolean> {
  if (attendanceTargetColumns !== null) return attendanceTargetColumns;
  const { error } = await withTimeout(
    supabase.from("attendance").select(ATTENDANCE_TARGET_SELECT).limit(0),
    8000,
  );
  attendanceTargetColumns = !error;
  return attendanceTargetColumns;
}

/**
 * Runtime probe for the time-window columns (time_from/time_to) added by
 * supabase/absences-migration.sql. Probed on its own so a database that has
 * the target columns but not these still loads the log (rows then fall back to
 * the legacy `time` value for the Time From / Time To cells).
 */
let attendanceTimeRangeColumns: boolean | null = null;
async function hasAbsenceTimeRangeColumns(): Promise<boolean> {
  if (attendanceTimeRangeColumns !== null) return attendanceTimeRangeColumns;
  const { error } = await withTimeout(
    supabase.from("attendance").select(ATTENDANCE_TIME_RANGE_SELECT).limit(0),
    8000,
  );
  attendanceTimeRangeColumns = !error;
  return attendanceTimeRangeColumns;
}

let attendanceStudentIdColumn: boolean | null = null;
async function hasAbsenceStudentIdColumn(): Promise<boolean> {
  if (attendanceStudentIdColumn !== null) return attendanceStudentIdColumn;
  attendanceStudentIdColumn = await hasColumn("attendance", "student_id");
  return attendanceStudentIdColumn;
}

let attendanceTeacherIdColumn: boolean | null = null;
async function hasAbsenceTeacherIdColumn(): Promise<boolean> {
  if (attendanceTeacherIdColumn !== null) return attendanceTeacherIdColumn;
  attendanceTeacherIdColumn = await hasColumn("attendance", "teacher_id");
  return attendanceTeacherIdColumn;
}

/** Select list for attendance reads: optional columns when available. */
async function attendanceSelect(): Promise<string> {
  const [targets, timeRange] = await Promise.all([
    hasAbsenceTargetColumns(),
    hasAbsenceTimeRangeColumns(),
  ]);
  const optional = [
    targets ? ATTENDANCE_TARGET_SELECT : null,
    timeRange ? ATTENDANCE_TIME_RANGE_SELECT : null,
  ].filter(Boolean);
  return optional.length > 0
    ? `${ATTENDANCE_SELECT}, ${optional.join(", ")}`
    : ATTENDANCE_SELECT;
}

function attendanceFromRow(row: AttendanceRow): AttendanceRecord {
  const targetType = (row.target_type ?? row.type) as AttendanceTargetType;
  // time_from/time_to are `time` columns in the live database, so PostgREST
  // returns "09:00:00"; normalize them and rebuild the display window.
  const timeFrom = normalizeClock(row.time_from);
  const timeTo = normalizeClock(row.time_to);
  const window = attendanceTimeWindow(timeFrom, timeTo);
  return {
    id: row.id,
    type: row.type,
    fullName: row.full_name,
    className: row.class_name,
    program: row.program,
    training: row.training,
    date: row.date,
    time: window ?? normalizeClock(row.time),
    timeFrom,
    timeTo,
    targetType,
    userId: row.user_id ?? null,
    programTier: row.program_tier ?? row.program ?? null,
    trainingId: row.training_id ?? null,
    absenceDate: row.absence_date ?? row.date ?? null,
    absenceTime: row.absence_time ?? window ?? normalizeClock(row.time),
  };
}

/**
 * All attendance log rows, newest date/time first. Program/training are
 * resolved from the students/teachers tables when a row lacks them, so the
 * grid never shows dashes for records written before those columns existed.
 */
export async function loadAttendanceRecords(): Promise<AttendanceRecord[]> {
  const capabilities = await generalTrashCapabilities();
  const select = await attendanceSelect();
  const { data, error } = capabilities.attendance
    ? await withTimeout(
        supabase
          .from("attendance")
          .select(select)
          .or("is_deleted.is.false,is_deleted.is.null")
          .order("date", { ascending: false })
          .order("time", { ascending: false }),
      )
    : await withTimeout(
        supabase
          .from("attendance")
          .select(select)
          .order("date", { ascending: false })
          .order("time", { ascending: false }),
      );
  if (error) throw new Error(error.message);
  // The select list is built at runtime (optional target columns), so the
  // generated row type is not usable here — the probe above guarantees shape.
  let records = (data ?? []).map((row) =>
    attendanceFromRow(row as unknown as AttendanceRow),
  );
  if (!capabilities.attendance) {
    records = records.filter(
      (a) => !localGeneralTrashDeletedAt.has(generalTrashKey("attendance", a.id)),
    );
  }
  return enrichAttendancePrograms(records);
}

/**
 * Backfills program/training (and class_name) for attendance rows that were
 * saved before those columns existed by looking up the person's own record.
 */
async function enrichAttendancePrograms(
  records: AttendanceRecord[],
): Promise<AttendanceRecord[]> {
  if (!records.some((r) => !r.program || !r.training)) return records;
  const [students, teachers] = await Promise.all([listStudents(), listTeachers()]);
  const studentByLowerName = new Map<string, Student>();
  for (const s of students) studentByLowerName.set(s.fullName.toLowerCase(), s);
  const teacherByLowerName = new Map<string, Teacher>();
  for (const t of teachers) teacherByLowerName.set(t.fullName.toLowerCase(), t);
  return records.map((r) => {
    if (r.type === "student") {
      const s = studentByLowerName.get(r.fullName.toLowerCase());
      if (!s) return r;
      return {
        ...r,
        program: r.program ?? s.program ?? null,
        training: r.training ?? s.training ?? null,
        className: r.className ?? s.training ?? null,
      };
    }
    const t = teacherByLowerName.get(r.fullName.toLowerCase());
    if (!t) return r;
    return {
      ...r,
      program: r.program ?? t.program ?? null,
      training: r.training ?? t.training ?? null,
      className: r.className ?? t.specialty ?? null,
    };
  });
}

/** A student's own attendance history (type=student), newest date first. */
export async function loadStudentAttendance(
  fullName: string,
): Promise<AttendanceRecord[]> {
  const capabilities = await generalTrashCapabilities();
  const select = await attendanceSelect();
  const { data, error } = capabilities.attendance
    ? await withTimeout(
        supabase
          .from("attendance")
          .select(select)
          .eq("type", "student")
          .eq("full_name", fullName)
          .or("is_deleted.is.false,is_deleted.is.null")
          .order("date", { ascending: false })
          .order("time", { ascending: false }),
      )
    : await withTimeout(
        supabase
          .from("attendance")
          .select(select)
          .eq("type", "student")
          .eq("full_name", fullName)
          .order("date", { ascending: false })
          .order("time", { ascending: false }),
      );
  if (error) throw new Error(error.message);
  let rows = (data ?? []).map((row) =>
    attendanceFromRow(row as unknown as AttendanceRow),
  );
  if (!capabilities.attendance) {
    rows = rows.filter(
      (a) => !localGeneralTrashDeletedAt.has(generalTrashKey("attendance", a.id)),
    );
  }
  return rows;
}

/** Shape accepted for writing attendance rows (modal + Excel import). */
export interface AttendanceInput {
  type: AttendanceTargetType;
  fullName: string;
  className?: string | null;
  program?: string | null;
  training?: string | null;
  date: string;
  time?: string | null;
  /** Normalized target fields written by the Add Absence modal. */
  targetType?: AttendanceTargetType;
  userId?: string | null;
  studentId?: string | null;
  teacherId?: string | null;
  programTier?: string | null;
  trainingId?: string | null;
  absenceDate?: string | null;
  absenceTime?: string | null;
  /** Time From / Time To as typed in the Add Absence modal. */
  timeFrom?: string | null;
  timeTo?: string | null;
}

interface AttendanceWriteRow {
  type: AttendanceTargetType;
  full_name: string;
  class_name: string;
  program: string | null;
  training: string | null;
  date: string | null;
  time: string | null;
  target_type?: string;
  user_id?: string | null;
  student_id?: string | null;
  teacher_id?: string | null;
  program_tier?: string | null;
  training_id?: string | null;
  absence_date?: string | null;
  absence_time?: string | null;
  time_from?: string | null;
  time_to?: string | null;
}

interface AttendancePersonFallback {
  program: string | null;
  training: string | null;
  classFallback: string | null;
}

/**
 * Builds a lookup of program/training/class fallbacks for every person whose
 * attendance rows are missing them, so writes never leave the columns NULL
 * when the person's students/teachers record carries the values.
 *
 * Scoped conditionally: only queries students when student records need them,
 * and only queries teachers when teacher records need them.
 */
async function resolveAttendancePeople(
  records: AttendanceInput[],
): Promise<Map<string, AttendancePersonFallback>> {
  const needsStudents = records.some(
    (r) =>
      (r.targetType ?? r.type) === "student" &&
      (!r.program?.trim() || !r.training?.trim()),
  );
  const needsTeachers = records.some(
    (r) =>
      (r.targetType ?? r.type) === "teacher" &&
      (!r.program?.trim() || !r.training?.trim()),
  );
  if (!needsStudents && !needsTeachers) return new Map();

  const [students, teachers] = await Promise.all([
    needsStudents ? listStudents().catch(() => []) : Promise.resolve([]),
    needsTeachers ? listTeachers().catch(() => []) : Promise.resolve([]),
  ]);

  const people = new Map<string, AttendancePersonFallback>();
  for (const s of students) {
    people.set(`student:${s.fullName.toLowerCase()}`, {
      program: s.program ?? null,
      training: s.training ?? null,
      classFallback: s.training ?? null,
    });
  }
  for (const t of teachers) {
    people.set(`teacher:${t.fullName.toLowerCase()}`, {
      program: t.program ?? null,
      training: t.training ?? null,
      classFallback: t.specialty ?? null,
    });
  }
  return people;
}

/** "08:00" + "10:00" -> "08:00 - 10:00" (null when neither is set). */
function attendanceTimeWindow(
  timeFrom?: string | null,
  timeTo?: string | null,
): string | null {
  const parts = [timeFrom?.trim(), timeTo?.trim()].filter(
    (part): part is string => Boolean(part),
  );
  return parts.length > 0 ? parts.join(" - ") : null;
}

/** "09:00:00" / "9:00" -> "09:00"; anything unexpected is returned as typed. */
function normalizeClock(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(trimmed);
  return match ? `${match[1].padStart(2, "0")}:${match[2]}` : trimmed;
}

/**
 * Splits a stored/imported value into a window: a legacy "08:00 - 10:00"
 * string (what `time` used to hold) or a single "08:00" clock value.
 */
function splitClockWindow(value?: string | null): {
  from: string | null;
  to: string | null;
} {
  const trimmed = value?.trim();
  if (!trimmed) return { from: null, to: null };
  const [from = "", to = ""] = trimmed.split(/\s*(?:-|\u2013|\u2014)\s*/);
  return { from: normalizeClock(from), to: normalizeClock(to) };
}

async function attendanceToWriteRows(
  records: AttendanceInput[],
): Promise<AttendanceWriteRow[]> {
  const people = await resolveAttendancePeople(records);
  return records.map((r) => {
    const person = people.get(`${r.type}:${r.fullName.toLowerCase()}`);
    const program = r.program?.trim() || person?.program?.trim() || null;
    const training = r.training?.trim() || person?.training?.trim() || null;
    const parsed = splitClockWindow(r.time);
    const timeFrom = normalizeClock(r.timeFrom) ?? parsed.from;
    const timeTo = normalizeClock(r.timeTo) ?? parsed.to;
    return {
      type: r.type,
      full_name: r.fullName,
      // class_name is NOT NULL in live deployments — always supply a value so
      // inserts never fail on the constraint (default matches existing rows).
      class_name:
        r.className?.trim() || training || program || person?.classFallback || "General",
      program,
      training,
      date: r.date || null,
      // `time` holds ONE clock value: it is a `time` column in the live table
      // and rejects a "08:00 - 10:00" range with 22009. The window is carried
      // by time_from/time_to and mirrored as text into absence_time.
      time: timeFrom ?? timeTo,
      time_from: timeFrom,
      time_to: timeTo,
    };
  });
}

/**
 * Adds the normalized three-target and time-window columns. Every write sends
 * them unconditionally (no client-side schema probe). The clock values are
 * single times because `time`/`time_from`/`time_to` are `time` columns in the
 * live table, and only the text `absence_time` takes the joined window.
 *
 * Automatically assigns student_id / teacher_id if those columns exist in the table,
 * ensuring students have student_id set and teachers have teacher fields assigned cleanly
 * without causing foreign key errors on student references.
 */
async function attendanceToWriteRowsWithTargets(
  records: AttendanceInput[],
): Promise<AttendanceWriteRow[]> {
  const [rows, hasStudentId, hasTeacherId] = await Promise.all([
    attendanceToWriteRows(records),
    hasAbsenceStudentIdColumn(),
    hasAbsenceTeacherIdColumn(),
  ]);

  return rows.map((row, index) => {
    const input = records[index];
    // An explicit null clears the bound; `undefined` inherits whatever the
    // legacy `time` value parsed into above.
    const timeFrom =
      input.timeFrom === undefined
        ? row.time_from ?? null
        : normalizeClock(input.timeFrom);
    const timeTo =
      input.timeTo === undefined
        ? row.time_to ?? null
        : normalizeClock(input.timeTo);

    const isStudent = (input.targetType ?? input.type) === "student";
    const isTeacher = (input.targetType ?? input.type) === "teacher";
    const selectedId =
      input.studentId ?? input.teacherId ?? input.userId ?? null;

    const baseRow: AttendanceWriteRow = {
      ...row,
      target_type: input.targetType ?? input.type,
      user_id: selectedId,
      program_tier: isTeacher ? null : (input.programTier ?? row.program),
      // Teachers do not link to trainings, so training_id is kept null for teachers
      training_id: isTeacher ? null : (input.trainingId ?? null),
      time_from: timeFrom,
      time_to: timeTo,
      time: timeFrom ?? timeTo,
      absence_date: input.absenceDate ?? input.date ?? null,
      // absence_time is text, so it keeps the human-readable window.
      absence_time:
        input.absenceTime === undefined
          ? attendanceTimeWindow(timeFrom, timeTo) ?? row.time
          : input.absenceTime?.trim() || null,
    };

    if (hasStudentId) {
      baseRow.student_id = isStudent ? selectedId : null;
    }
    if (hasTeacherId) {
      baseRow.teacher_id = isTeacher ? selectedId : null;
    }

    return baseRow;
  });
}

/**
 * A check-constraint failure on `type` / `target_type` means a database still
 * allows only student/teacher (the live constraint is named either
 * attendance_type_check or attendance_target_type_check), so a full-class
 * absence is refused until the patch in supabase/absences-migration.sql
 * rebuilds it.
 */
function attendanceWriteError(message: string): Error {
  if (/attendance_(target_)?type_check/.test(message)) {
    return new Error(
      'Full-class absences need the "full_class" target in the attendance type check — run supabase/absences-migration.sql in the Supabase SQL Editor.',
    );
  }
  return new Error(message);
}

/** Writes attendance rows straight into the attendance table. */
export async function insertAttendanceRecords(
  records: AttendanceInput[],
): Promise<void> {
  if (records.length === 0) return;
  const rows = await attendanceToWriteRowsWithTargets(records);
  const { error } = await withTimeout(supabase.from("attendance").insert(rows));
  if (error) throw attendanceWriteError(error.message);
}

/** Updates an existing attendance row in place. */
export async function updateAttendanceRecord(
  id: string,
  input: AttendanceInput,
): Promise<void> {
  const [row] = await attendanceToWriteRowsWithTargets([input]);
  const { error } = await withTimeout(
    supabase.from("attendance").update(row).eq("id", id),
  );
  if (error) throw attendanceWriteError(error.message);
}

/** One attendance row fixed by the reconciliation sync. */
export interface AttendanceSyncDetail {
  id: string;
  type: AttendanceTargetType;
  fullName: string;
  changed: {
    program: boolean;
    training: boolean;
    className: boolean;
  };
}

/** Result of a sync run, for the Settings > System "Sync Data" control. */
export interface AttendanceSyncSummary {
  scanned: number;
  needingFix: number;
  matched: number;
  updated: number;
  unmatched: number;
  failed: number;
  details: AttendanceSyncDetail[];
}

/**
 * Data reconciliation: scans the attendance log for rows where program,
 * training or class_name are missing, cross-references every row with the
 * students/teachers tables by matching full_name (case-insensitive) and
 * UPDATEs the attendance columns with the person's profile values. Explicit
 * values already stored are never overwritten — only NULLs and the generic
 * "General" class_name sentinel are backfilled.
 */
export async function reconcileAttendanceProfiles(): Promise<AttendanceSyncSummary> {
  const capabilities = await generalTrashCapabilities();
  const { data, error } = capabilities.attendance
    ? await withTimeout(
        supabase
          .from("attendance")
          .select(ATTENDANCE_SELECT)
          .or("is_deleted.is.false,is_deleted.is.null"),
      )
    : await withTimeout(supabase.from("attendance").select(ATTENDANCE_SELECT));
  if (error) throw new Error(error.message);

  const rows = (data ?? []) as AttendanceRow[];

  const [students, teachers] = await Promise.all([listStudents(), listTeachers()]);
  const people = new Map<
    string,
    { program: string | null; training: string | null; specialty: string | null }
  >();
  for (const s of students) {
    people.set(`student:${s.fullName.toLowerCase()}`, {
      program: s.program ?? null,
      training: s.training ?? null,
      specialty: null,
    });
  }
  for (const t of teachers) {
    people.set(`teacher:${t.fullName.toLowerCase()}`, {
      program: t.program ?? null,
      training: t.training ?? null,
      specialty: t.specialty?.trim() || null,
    });
  }

  const summary: AttendanceSyncSummary = {
    scanned: rows.length,
    needingFix: 0,
    matched: 0,
    updated: 0,
    unmatched: 0,
    failed: 0,
    details: [],
  };

  for (const row of rows) {
    const needsProgram = !row.program?.trim();
    const needsTraining = !row.training?.trim();
    const hasGenericClass =
      !row.class_name?.trim() || row.class_name.trim() === "General";
    if (!needsProgram && !needsTraining && !hasGenericClass) continue;
    summary.needingFix += 1;

    const person = people.get(`${row.type}:${row.full_name.toLowerCase()}`);
    if (!person) {
      summary.unmatched += 1;
      continue;
    }
    summary.matched += 1;

    const changed = {
      program: needsProgram && !!person.program?.trim(),
      training: needsTraining && !!person.training?.trim(),
      className:
        hasGenericClass &&
        (!!person.training?.trim() || !!person.program?.trim() || !!person.specialty),
    };
    if (!changed.program && !changed.training && !changed.className) continue;

    const patch: { program: string | null; training: string | null; class_name: string | null } = {
      program: changed.program ? person.program!.trim() : row.program ?? null,
      training: changed.training ? person.training!.trim() : row.training ?? null,
      class_name:
        changed.className
          ? person.training?.trim() || person.program?.trim() || person.specialty || "General"
          : row.class_name ?? null,
    };

    const { error: updateError } = await withTimeout(
      supabase.from("attendance").update(patch).eq("id", row.id),
    );
    if (updateError) {
      summary.failed += 1;
      continue;
    }
    summary.updated += 1;
    summary.details.push({
      id: row.id,
      type: row.type,
      fullName: row.full_name,
      changed,
    });
  }

  return summary;
}

/**
 * Soft-deletes: moves rows to the general Trash when the columns exist.
 */
export async function softDeleteAttendance(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.attendance) {
    const now = new Date().toISOString();
    for (const id of ids)
      localGeneralTrashDeletedAt.set(generalTrashKey("attendance", id), now);
    return;
  }
  const now = new Date().toISOString();
  const { error } = await withTimeout(
    supabase
      .from("attendance")
      .update({ is_deleted: true, deleted_at: now })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Restores soft-deleted attendance rows back to the active log. */
export async function restoreAttendance(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.attendance) {
    for (const id of ids)
      localGeneralTrashDeletedAt.delete(generalTrashKey("attendance", id));
    return;
  }
  const { error } = await withTimeout(
    supabase
      .from("attendance")
      .update({ is_deleted: false, deleted_at: null })
      .in("id", ids),
  );
  if (error) throw new Error(error.message);
}

/** Permanent delete: destroys rows immediately (used by the Trash page). */
export async function hardDeleteAttendance(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const { error } = await withTimeout(
    supabase.from("attendance").delete().in("id", ids),
  );
  if (error) throw new Error(error.message);
}

// --------------------------------------------------------- absence billets

/**
 * A generated student absence ticket ("billet d'absence").
 *
 * Every printed field is a snapshot copied out of the attendance row at
 * generation time: the archive must keep showing the ticket that was handed to
 * the student even after the log row is edited, trashed or purged.
 *
 * The column names follow the live `absence_billets` table, which carries BOTH
 * a required unique `billet_code` and the printable `verification_code` — the
 * app writes the same code into both.
 */
export interface AbsenceBillet {
  id: string;
  /** attendance.id the ticket was generated from, null for a manual one. */
  attendanceId: string | null;
  /** students.id, when the attendance row recorded an individual target. */
  studentId: string | null;
  studentName: string;
  className: string | null;
  /** Course / subject printed on the ticket. */
  subject: string | null;
  teacherName: string | null;
  absenceDate: string | null;
  /** Display window ("08:00 - 10:00"). */
  timeSlot: string | null;
  /** Unique verification code printed on the ticket. */
  code: string;
  createdAt: string;
}

interface AbsenceBilletRow {
  id: string;
  attendance_id: string | null;
  student_id: string | null;
  student_name: string;
  class_name: string | null;
  subject: string | null;
  teacher_name: string | null;
  absence_date: string | null;
  time_slot: string | null;
  absence_time: string | null;
  verification_code: string | null;
  billet_code: string | null;
  created_at: string;
}

const ABSENCE_BILLET_SELECT =
  "id, attendance_id, student_id, student_name, class_name, subject, teacher_name, absence_date, time_slot, absence_time, verification_code, billet_code, created_at";

const ABSENCE_BILLETS_MISSING =
  "The billet archive is not set up yet. Run supabase/absence-billets-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let absenceBilletsTable: boolean | null = null;

/**
 * Runtime probe for the absence_billets table (supabase/absence-billets-
 * migration.sql). Reads degrade to an empty archive while it is missing; a
 * generation fails with the migration message instead of losing the ticket.
 *
 * The probe selects every column the archive reads, not just `id`: a database
 * that ran the pre-`subject` revision of the migration has the table but not
 * these columns, and PostgREST would reject the whole query (42703) instead of
 * showing the actionable message.
 */
async function hasAbsenceBilletsTable(): Promise<boolean> {
  if (absenceBilletsTable !== null) return absenceBilletsTable;
  const { error } = await withTimeout(
    supabase.from("absence_billets").select(ABSENCE_BILLET_SELECT).limit(0),
    8000,
  );
  absenceBilletsTable = !error;
  return absenceBilletsTable;
}

function absenceBilletFromRow(row: AbsenceBilletRow): AbsenceBillet {
  return {
    id: row.id,
    attendanceId: row.attendance_id ?? null,
    studentId: row.student_id ?? null,
    studentName: row.student_name,
    className: row.class_name ?? null,
    subject: row.subject ?? null,
    teacherName: row.teacher_name ?? null,
    absenceDate: row.absence_date ?? null,
    timeSlot: row.time_slot || row.absence_time || null,
    code: row.verification_code || row.billet_code || "",
    createdAt: row.created_at,
  };
}

/** Every generated billet, newest first. Empty until the migration is applied. */
export async function listAbsenceBillets(): Promise<AbsenceBillet[]> {
  if (!(await hasAbsenceBilletsTable())) return [];
  const { data, error } = await withTimeout(
    supabase
      .from("absence_billets")
      .select(ABSENCE_BILLET_SELECT)
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as AbsenceBilletRow[]).map(
    absenceBilletFromRow,
  );
}

/** Fields the ticket dialog snapshots out of an attendance row. */
export type AbsenceBilletInput = Omit<AbsenceBillet, "id" | "createdAt">;

/**
 * Stores one generated ticket and returns the saved row (with its id).
 *
 * `billet_code` is the table's NOT NULL + UNIQUE column and
 * `verification_code` is the printed one; both receive the same generated
 * code so the archive can be read by either name.
 */
export async function saveAbsenceBillet(
  input: AbsenceBilletInput,
): Promise<AbsenceBillet> {
  if (!(await hasAbsenceBilletsTable())) {
    throw new Error(ABSENCE_BILLETS_MISSING);
  }
  const { data, error } = await withTimeout(
    supabase
      .from("absence_billets")
      .insert({
        attendance_id: input.attendanceId,
        student_id: input.studentId,
        student_name: input.studentName,
        class_name: input.className,
        subject: input.subject,
        teacher_name: input.teacherName,
        absence_date: input.absenceDate,
        time_slot: input.timeSlot,
        verification_code: input.code,
        billet_code: input.code,
      })
      .select(ABSENCE_BILLET_SELECT)
      .single(),
  );
  if (error) throw new Error(error.message);
  return absenceBilletFromRow(data as unknown as AbsenceBilletRow);
}

export interface BilletSessionContext {
  subject: string | null;
  teacherName: string | null;
}

/**
 * Class labels come from two places that punctuate differently — the branch
 * list writes "BTS · Contrôle qualité", the attendance/branch snapshot may say
 * "BTS - Contrôle qualité" — so separators collapse before comparing.
 */
function normalizeBilletLabel(value: string | null | undefined): string {
  return (value ?? "")
    .toLocaleLowerCase()
    .replace(/[·•\-–—]/g, " ")
    .replace(/['’`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Comparison key for a class label: the planning row may name the branch
 * ("CAP · Vendeur caissier étalagiste") while the attendance snapshot only
 * carries the training ("Vendeur caissier étalagiste"), so a leading branch
 * code is dropped and punctuation folded before comparing.
 */
function billetClassKey(value: string | null | undefined): string {
  return normalizeBilletLabel(value).replace(/^(cap|btp|bts)\s+/, "");
}

/** Start/end clock values of a "08:00 - 10:00" (or single "08:00") window. */
function clockWindow(value: string | null | undefined): [string, string] | null {
  const text = (value ?? "").trim();
  if (!text) return null;
  const parts = text.split(/\s*[–-]\s*/).filter(Boolean);
  const clock = (part: string) => {
    const match = /^(\d{1,2}):(\d{2})/.exec(part);
    return match ? `${match[1].padStart(2, "0")}:${match[2]}` : "";
  };
  const from = clock(parts[0] ?? "");
  if (!from) return null;
  return [from, clock(parts[1] ?? "")];
}

/** True when the session starts at the same clock time as the absence. */
function sameStart(
  sessionTime: string | null,
  absenceWindow: [string, string] | null,
): boolean {
  if (!absenceWindow) return false;
  const sessionWindow = clockWindow(sessionTime);
  return sessionWindow != null && sessionWindow[0] === absenceWindow[0];
}

/**
 * Subject and teacher for a generated ticket.
 *
 * `attendance` carries neither, so the class's planning is read for that day.
 * The class is matched on the training part of its label (planning rows may
 * prefix the branch code), and when several sessions share the class the
 * absence's own time window narrows them down. The answer is used only when it
 * is unambiguous: a blank teacher is preferred over printing a wrong name on a
 * signed document.
 */
export async function resolveBilletContext(
  className: string | null,
  date: string | null,
  timeSlot?: string | null,
  program?: string | null,
  training?: string | null,
): Promise<BilletSessionContext> {
  const day = date?.slice(0, 10) ?? "";
  const keys = new Set(
    [className, training, program, program && training ? `${program} ${training}` : null]
      .map((value) => billetClassKey(value))
      .filter(Boolean),
  );
  if (keys.size === 0 || !day) return { subject: null, teacherName: null };
  // Without class_name/session_time the session cannot be matched at all; the
  // ticket then keeps its class label and a blank teacher.
  if (!(await hasPlanningClassTimeColumns())) {
    return { subject: null, teacherName: null };
  }

  const { data, error } = await withTimeout(
    supabase
      .from("planning")
      .select("course, teacher_id, class_name, session_time")
      .eq("date", day),
  );
  if (error) throw new Error(error.message);

  let matches = ((data ?? []) as {
    course: string | null;
    teacher_id: string | null;
    class_name: string | null;
    session_time: string | null;
  }[]).filter((row) => keys.has(billetClassKey(row.class_name)));

  // A class can have several sessions in one day; the absence's own window
  // picks the right one without guessing.
  if (matches.length > 1) {
    const window = clockWindow(timeSlot);
    const byTime = window ? matches.filter((row) => sameStart(row.session_time, window)) : [];
    if (byTime.length === 1) matches = byTime;
  }

  // Still ambiguous only when the day holds distinct sessions: identical
  // subject and teacher across all of them is still a safe answer.
  if (matches.length > 1) {
    const subjects = new Set(matches.map((row) => row.course?.trim() || ""));
    const teachers = new Set(matches.map((row) => row.teacher_id ?? ""));
    if (subjects.size !== 1 || teachers.size !== 1) {
      return { subject: null, teacherName: null };
    }
  }

  if (matches.length === 0) return { subject: null, teacherName: null };
  const [session] = matches;

  let teacherName: string | null = null;
  if (session.teacher_id) {
    const { data: teacher, error: teacherError } = await withTimeout(
      supabase
        .from("teachers")
        .select("full_name")
        .eq("id", session.teacher_id)
        .maybeSingle(),
    );
    if (teacherError) throw new Error(teacherError.message);
    teacherName =
      (teacher as { full_name: string } | null)?.full_name ?? null;
  }

  return { subject: session.course?.trim() || null, teacherName };
}

// ---------------------------------------------------------------- courses

interface CourseRow {
  id: string;
  title: string;
  /** Material (matière) the course is taught under. Optional schema. */
  subject: string | null;
  /** Exact branch_materials row (supabase/courses-material-id-migration.sql). */
  material_id?: string | null;
  description: string | null;
  program_id: string | null;
  training_id: string | null;
  teacher_id: string | null;
  programs: { code: string } | null;
  trainings: { name: string } | null;
  day: string;
  time_slot: string;
  thumbnail_url: string | null;
  published_at: string | null;
  // `courses.materials` is jsonb, and rows written by an older build stored the
  // value DOUBLE-ENCODED - the column holds the *text* of a JSON array instead
  // of a JSON array, so PostgREST hands back a string. Anything that then calls
  // .map() on it throws "materials.map is not a function". Typed as unknown
  // because the wire value really can be a string, an array or null.
  materials: unknown;
  // Course-detail metadata. `level`, `format` and `duration` are short display
  // strings, not enum keys or a minute count.
  subtitle: string | null;
  level: string | null;
  duration: string | null;
  format: string | null;
  skills: string[] | null;
  syllabus: string | null;
}

/**
 * Coerces a jsonb value into a list of course materials, healing the
 * double-encoded rows described on CourseRow.materials. Exported because the
 * course detail views also map over this value and must survive both the
 * double-encoded string and junk entries inside the array. Anything that is not
 * a usable material object is dropped rather than reaching a .map() consumer.
 */
export function toMaterialList(value: unknown): CourseMaterial[] | undefined {
  let candidate = value;
  if (typeof candidate === "string") {
    const text = candidate.trim();
    if (!text) return undefined;
    try {
      candidate = JSON.parse(text);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(candidate)) return undefined;
  const materials = candidate.filter(
    (entry): entry is CourseMaterial =>
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as CourseMaterial).name === "string" &&
      typeof (entry as CourseMaterial).url === "string",
  );
  return materials.length > 0 ? materials : undefined;
}

/**
 * Same coercion for `courses.skills` (text[]) - never assume PostgREST sent an
 * array, and drop non-strings so a stray object cannot reach React as a child.
 */
export function toSkillList(value: unknown): string[] | undefined {
  if (typeof value === "string") {
    // Tolerate a single comma-separated string as well as a real array.
    const parts = value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length > 0 ? parts : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const skills = value.filter((s): s is string => typeof s === "string" && s.trim() !== "");
  return skills.length > 0 ? skills : undefined;
}

function courseFromRow(row: CourseRow): TeacherCourseRecord {
  return {
    id: row.id,
    teacherId: row.teacher_id ?? "",
    subject: row.subject ?? undefined,
    materialId: row.material_id ?? undefined,
    program: row.programs?.code ?? "",
    training: row.trainings?.name ?? "",
    programId: row.program_id ?? undefined,
    trainingId: row.training_id ?? undefined,
    name: row.title,
    description: row.description ?? undefined,
    day: row.day ?? undefined,
    time: row.time_slot ?? undefined,
    thumbnail: row.thumbnail_url ?? undefined,
    published: row.published_at ?? undefined,
    materials: toMaterialList(row.materials),
    subtitle: row.subtitle ?? undefined,
    level: row.level ?? undefined,
    duration: row.duration ?? undefined,
    format: row.format ?? undefined,
    skills: toSkillList(row.skills),
    syllabus: row.syllabus ?? undefined,
  };
}

const COURSE_SELECT = "*, programs(code), trainings(name)";

/**
 * Turns a Storage upload failure into an actionable message naming the exact
 * bucket. The three buckets are created with the Storage block in
 * supabase/schema.sql, and this app has NO Supabase Auth accounts (operators and
 * teachers authenticate against the teachers/students password columns, so every
 * Storage request carries the anon key and the JWT role 'anon'). An RLS violation
 * therefore always means the bucket exists but storage.objects has no policy for
 * 'anon' — never that a session is missing.
 */
function courseStorageUploadError(
  error: unknown,
  bucket: string,
  label: string,
): Error {
  const e = (error ?? {}) as {
    message?: string;
    code?: string;
    statusCode?: string | number;
  };
  const message = `${e.message ?? ""}`;
  const code = `${e.code ?? ""}`.toLowerCase();
  const status = `${e.statusCode ?? ""}`;

  // Missing bucket. Requires the word "bucket" in the message so an
  // "Object not found" (a path collision) is not misreported as a missing
  // bucket.
  if (
    code === "nosuchbucket" ||
    status === "404" ||
    /\bbucket\b[^.]*\b(not found|does not exist|doesn't exist)\b/i.test(message)
  ) {
    return new Error(
      `${label} upload failed: the '${bucket}' storage bucket does not exist. Create it by running the Storage block in supabase/schema.sql.`,
    );
  }

  // The bucket exists but rejects the write. This app has no Supabase Auth
  // accounts, so the request runs as 'anon' and needs an anon INSERT policy.
  if (/row[- ]level security|violates row/i.test(message) || code === "42501") {
    return new Error(
      `${label} upload failed: the '${bucket}' bucket has no Storage insert policy for the 'anon' role. This app uses no Supabase Auth, so uploads always run as 'anon' — run the Storage block in supabase/schema.sql to grant select + insert on storage.objects to anon.`,
    );
  }

  return new Error(`${label} upload failed: ${message}`);
}

/**
 * Uploads a blob to one of the per-media-type course Storage buckets and
 * returns its public URL. `getPublicUrl` bakes the bucket name into the URL
 * (/storage/v1/object/public/<bucket>/<path>), which is what the student course
 * detail renders.
 */
async function uploadToCourseBucket(
  bucket: string,
  filePath: string,
  body: Blob,
  contentType: string | undefined,
  label: string,
): Promise<string> {
  try {
    const { error } = await withTimeout(
      supabase.storage.from(bucket).upload(filePath, body, {
        cacheControl: "3600",
        contentType,
        upsert: false,
      }),
      UPLOAD_TIMEOUT_MS,
    );
    if (error) throw courseStorageUploadError(error, bucket, label);
  } catch (error) {
    // withTimeout rejects with the query wording; say what actually happened.
    if (error instanceof Error && /timed out/i.test(error.message)) {
      throw new Error(
        `${label} upload failed: the transfer took longer than 15 minutes. Check your connection and try again.`,
      );
    }
    throw error;
  }
  return supabase.storage.from(bucket).getPublicUrl(filePath).data.publicUrl;
}

/**
 * Uploads a course thumbnail (the card/cover image) to the 'cours-covers'
 * bucket. The file must be a JPEG — the form downscales to one before this call.
 */
export async function uploadCourseThumbnail(
  image: Blob,
  teacherId: string,
): Promise<string> {
  const filePath = `teacher-${teacherId}/${crypto.randomUUID()}.jpg`;
  return uploadToCourseBucket(
    COURSE_COVERS_BUCKET,
    filePath,
    image,
    "image/jpeg",
    "Thumbnail",
  );
}

/**
 * Uploads a course material file to the bucket matching its media type:
 * videos to 'cours-videos', PDFs to 'cours-PDF', anything else to
 * 'cours-covers'. The filename is sanitized and namespaced under the teacher to
 * keep paths collision-free. The MIME type is passed for the object metadata;
 * the bucket is chosen from the name when the browser did not report a type.
 */
export async function uploadCourseMaterial(
  file: Blob,
  fileName: string,
  teacherId: string,
): Promise<string> {
  const safe = fileName
    .replace(/[^a-z0-9._-]+/gi, "-")
    .replace(/^-+|-+$/g, "");
  const filePath = `teacher-${teacherId}/materials/${crypto.randomUUID()}-${safe}`;
  const fileType = file.type || undefined;
  return uploadToCourseBucket(
    bucketForMaterial(fileName, fileType),
    filePath,
    file,
    fileType,
    "Course material",
  );
}

// ------------------------------------------------------ course materials DB
//
// Teacher-created courses can carry a `materials` jsonb list ({name, type,
// url}). Older deployments don't have that column, so probe it at runtime
// (same pattern as detectPaymentsCapabilities) and only write it when present
// — otherwise saving a course would fail on a database without the column.

let courseMaterialsColumnPromise: Promise<boolean> | null = null;

async function hasCourseMaterialsColumn(): Promise<boolean> {
  if (!courseMaterialsColumnPromise) {
    courseMaterialsColumnPromise = hasColumn("courses", "materials").catch(
      () => false,
    );
  }
  return courseMaterialsColumnPromise;
}

// `courses.subject` (the matière) is added by
// supabase/course-subject-migration.sql. Probed once per app load; a write that
// names a material on a database without the column gets the migration hint
// instead of silently dropping the link.
let courseSubjectColumnPromise: Promise<boolean> | null = null;

async function hasCourseSubjectColumn(): Promise<boolean> {
  if (!courseSubjectColumnPromise) {
    courseSubjectColumnPromise = hasColumn("courses", "subject").catch(
      () => false,
    );
  }
  return courseSubjectColumnPromise;
}

// `courses.material_id` (supabase/courses-material-id-migration.sql) is the
// clean reference to a branch_materials row. Optional schema: without the
// column the `subject` snapshot still links the course, so the save proceeds.
let courseMaterialIdColumnPromise: Promise<boolean> | null = null;

async function hasCourseMaterialIdColumn(): Promise<boolean> {
  if (!courseMaterialIdColumnPromise) {
    courseMaterialIdColumnPromise = hasColumn("courses", "material_id").catch(
      () => false,
    );
  }
  return courseMaterialIdColumnPromise;
}

// ------------------------------------------------- course detail capabilities
//
// Retired: the courses metadata columns (subtitle, level, duration, format,
// skills, syllabus) and the course_reviews table are now part of the schema and
// written unconditionally. They were probed here while the deployment still
// lacked them; the probe and its "not available" notices are gone.

/**
 * Teacher-created courses. Server-side filter by ANY of the supplied options:
 * - `teacherId` limits to that teacher's own rows (`.eq("teacher_id", ...)`)
 * - `programId`/`trainingId` limit to a specific class (`.eq("program_id", ...)`
 *   and `.eq("training_id", ...)`, matching the student portal's lookup)
 * Pass `{}` to fetch ALL courses (the merged-schedule fallback).
 */
export async function listTeacherCourses(
  options: {
    teacherId?: string;
    programId?: string;
    trainingId?: string;
  } = {},
): Promise<TeacherCourseRecord[]> {
  const eq: Record<string, string> = {};
  if (options.teacherId) eq.teacher_id = options.teacherId;
  if (options.programId) eq.program_id = options.programId;
  if (options.trainingId) eq.training_id = options.trainingId;
  return (
    await rows<CourseRow>(
      "courses",
      Object.keys(eq).length > 0 ? { eq } : undefined,
      COURSE_SELECT,
    )
  ).map(courseFromRow);
}

/** Insert-or-update by id. Throws with the database message on failure. */
export async function saveTeacherCourse(
  record: TeacherCourseRecord,
): Promise<void> {
  // A class lookup is best-effort: if it is slow or fails, the save still
  // attempts to resolve the pair from the record's ids/names. The result is
  // validated below — a course row without program_id/training_id is listed for
  // its teacher but never reaches the student portal.
  let programId = "";
  let trainingId = "";
  try {
    ({ programId, trainingId } = await courseTargetIds(record));
  } catch {
    // Only a UUID or NULL may reach Postgres; the guard below reports the
    // actionable error instead of writing a half-scoped row.
  }
  if (!isUuid(programId) || !isUuid(trainingId)) {
    throw new Error(
      "A course must belong to a program and a training. Select both before saving. / Un cours doit appartenir à un programme et à une formation. Sélectionnez les deux avant d'enregistrer.",
    );
  }
  const payload: Record<string, unknown> = {
    id: record.id,
    title: record.name,
    description: record.description ?? null,
    program_id: programId,
    training_id: trainingId,
    teacher_id: record.teacherId,
    thumbnail_url: record.thumbnail ?? null,
    published_at: record.published ?? null,
  };
  // Persist attached materials ({name,type,url}) only when the live courses
  // table actually has the materials column (runtime probe, same pattern as
  // detectPaymentsCapabilities). Without it this write would fail and block a
  // teacher from creating/editing courses on a stock database.
  if (record.materials && record.materials.length > 0) {
    const column = (await hasCourseMaterialsColumn()) === true;
    if (column) {
      payload.materials = record.materials;
    }
  }
  // The material link is what the student Cours filter groups by, so it is
  // never silently dropped: without the column the save fails with the exact
  // migration to run. An empty value still clears it when the column exists.
  const subject = record.subject?.trim() ?? "";
  const hasSubjectColumn = await hasCourseSubjectColumn();
  if (subject && !hasSubjectColumn) {
    throw new Error(
      "The courses.subject column is missing. Run supabase/course-subject-migration.sql in the Supabase SQL Editor, then reload.",
    );
  }
  if (hasSubjectColumn) payload.subject = subject || null;
  // `material_id` is the clean curriculum reference the student filter groups
  // by. It is an optional column: the `subject` snapshot above still links the
  // course when the migration has not run, so a save never fails over it.
  const materialId = isUuid(record.materialId ?? "")
    ? (record.materialId ?? "").trim()
    : "";
  if (await hasCourseMaterialIdColumn()) {
    payload.material_id = materialId || null;
  }
  // Course-detail metadata maps straight onto its columns. All six are part of
  // the schema, so they are always written; an emptied field is written as null
  // so clearing the input actually clears the stored value.
  payload.subtitle = record.subtitle ?? null;
  payload.level = record.level ?? null;
  payload.duration = record.duration ?? null;
  payload.format = record.format ?? null;
  payload.syllabus = record.syllabus ?? null;
  payload.skills = record.skills ?? null;
  // Report the real PostgREST message at once rather than letting the form sit
  // on "Saving…" until a generic timeout fires.
  try {
    const { error } = await withTimeout(
      supabase.from("courses").upsert(payload, {
        onConflict: "id",
      }),
    );
    if (error) throw new Error(error.message);
  } catch (err) {
    throw new Error(err instanceof Error ? err.message : "The course could not be saved.");
  }
}

export interface TeacherCourseAssignment {
  program: string;
  training: string;
  programId: string;
  trainingId: string;
}

/** Lowercased, accent-stripped, punctuation collapsed to single spaces, so
 *  "Cybersecurity & Networking" and "cybersecurity-networking" compare equal. */
function normalizeSpecialtyKey(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Teacher `specialty` -> the single training it means, as "PROGRAM_CODE /
 * Training name" (or just the name when the training exists in one program).
 *
 * This table is the load-bearing part. `specialty` is free text with no FK to
 * `trainings`, and the two vocabularies do not overlap: specialties are written
 * in English ("Interior Design"), trainings in French trade names ("Décoration
 * et Design d'intérieur"). No amount of string matching bridges that, so the
 * translation is declared here rather than guessed at read time.
 *
 * The program code is required wherever a training name is duplicated across
 * programs — "Comptable d'entreprise" exists under both BTP and BTS, so an
 * unqualified name is genuinely ambiguous and would be refused.
 *
 * Keys are normalizeSpecialtyKey() output, NOT the raw string: lowercased,
 * accent-stripped, and every non-alphanumeric run (including `&`) collapsed to
 * a single space. "Warehouse & Logistics" therefore keys as
 * "warehouse logistics" — not "warehouse and logistics".
 */
const SPECIALTY_CLASS_ALIASES: Record<string, string> = {
  "warehouse logistics": "CAP / Agent d'entrepôt",
  "retail sales": "CAP / Vendeur caissier étalagiste",
  "pharmacy support": "BTP / Préparateur en Pharmacie",
  // Duplicate name across BTP and BTS — pinned to BTP, change if that group is hers.
  accounting: "BTP / Comptable d'entreprise",
  "international trade": "BTS / Commerce international",
  "quality control": "BTS / Contrôle qualité",
  // No ERP training exists; shares the IT support class.
  "erp consulting": "BTP / Technicien de Soutien en Informatique de Gestion",
  "cybersecurity networking": "BTS / Réseaux et sécurité informatique",
  "it support": "BTP / Technicien de Soutien en Informatique de Gestion",
  "interior design": "BTP / Décoration et Design d'intérieur",
  "industrial maintenance": "BTS / Maintenance industrielle",
};

/**
 * Resolves the class a teacher's `specialty` refers to, bypassing the profile's
 * program/training columns.
 *
 * Order: declared alias -> exact training name -> unique token overlap. Every
 * step must produce exactly ONE training. A specialty matching several
 * trainings is refused (returns null) rather than guessed, so a teacher can
 * never be shown another domain's roster by accident. Returns null when
 * nothing matches, which is what leaves the class page's banner in place.
 */
async function resolveClassFromSpecialty(
  specialty: string,
): Promise<TeacherCourseAssignment | null> {
  const key = normalizeSpecialtyKey(specialty);
  if (!key) return null;

  let programs: ProgramRow[];
  let trainings: TrainingRow[];
  try {
    [programs, trainings] = await Promise.all([listPrograms(), listTrainings()]);
  } catch {
    return null;
  }
  if (trainings.length === 0) return null;

  const codeOf = (programId: string) =>
    programs.find((p) => p.id === programId)?.code ?? "";

  // A "CODE / name" target pins the program; a bare name must be unique.
  const pick = (target: string): TrainingRow | null => {
    const slash = target.indexOf("/");
    const code = slash === -1 ? "" : target.slice(0, slash).trim();
    const name = normalizeSpecialtyKey(slash === -1 ? target : target.slice(slash + 1));
    const matches = trainings.filter((t) => {
      if (normalizeSpecialtyKey(t.name) !== name) return false;
      return !code || codeOf(t.program_id) === code;
    });
    return matches.length === 1 ? matches[0] : null;
  };

  const chosen =
    pick(SPECIALTY_CLASS_ALIASES[key] ?? "") ??
    pick(specialty) ??
    // Last resort: require a single training sharing every distinctive word, so
    // a partial hit can never tie two domains together.
    (() => {
      const words = key.split(" ").filter((w) => w.length > 3);
      if (words.length === 0) return null;
      const hits = trainings.filter((t) => {
        const name = normalizeSpecialtyKey(t.name);
        return words.every((w) => name.includes(w));
      });
      return hits.length === 1 ? hits[0] : null;
    })();

  if (!chosen) return null;
  return {
    program: codeOf(chosen.program_id),
    training: chosen.name,
    programId: chosen.program_id,
    trainingId: chosen.id,
  };
}

/**
 * Resolves the program/training a teacher teaches in. The teacher's profile
 * (teachers.program/training columns) wins when set; otherwise their
 * `specialty` text resolves the class, so a teacher who has only a specialty
 * is still importable. Finally it falls back to the class of the teacher's own
 * courses, so a teacher with existing courses keeps new ones in the same
 * program/training even before either is populated.
 */
export async function teacherCourseAssignment(
  teacherId: string,
): Promise<TeacherCourseAssignment> {
  const empty: TeacherCourseAssignment = {
    program: "",
    training: "",
    programId: "",
    trainingId: "",
  };
  try {
    const teacher = await getTeacherById(teacherId);
    if (teacher?.program && teacher?.training) {
      const { programId, trainingId } = await resolveProgramTrainingIds(
        teacher.program,
        teacher.training,
      );
      return {
        program: teacher.program,
        training: teacher.training,
        programId,
        trainingId,
      };
    }
    if (teacher?.specialty) {
      const bySpecialty = await resolveClassFromSpecialty(teacher.specialty);
      if (bySpecialty) return bySpecialty;
    }
  } catch {
    // Profile unreachable — try the teacher's own courses below.
  }
  try {
    const own = (await listTeacherCourses({ teacherId })).find(
      (c) => Boolean(c.programId && c.trainingId),
    );
    if (own?.programId && own.trainingId) {
      return {
        program: own.program,
        training: own.training,
        programId: own.programId,
        trainingId: own.trainingId,
      };
    }
  } catch {
    // Courses unreachable — fall back to the record's own values.
  }
  return empty;
}

export interface TeacherTeachingContext {
  /** Resolved class ("BTS" / "Commerce international"), empty when unknown. */
  program: string;
  training: string;
  programId: string;
  trainingId: string;
  /** Materials (matières) assigned to this teacher in any class. */
  materials: string[];
  /** True when the teacher demonstrably teaches something: a profile class, a
   *  class material, or at least one planning session. Transverse teachers
   *  (English, French, Arabic) have no program/training on their profile but
   *  are staffed through `branch_materials` / `planning`, so the course form
   *  must not claim they have no assignment. */
  hasAssignment: boolean;
}

/**
 * Everything the Add Course form needs about what a teacher actually teaches.
 * `teachers.program`/`training` are text columns and are often NULL for
 * transverse teachers, so the class materials and the planning rows are also
 * consulted. Each lookup is independent: a missing/optional table only drops
 * its own evidence instead of failing the whole context.
 */
export async function resolveTeacherTeachingContext(
  teacherId: string,
): Promise<TeacherTeachingContext> {
  const [assignment, materials, planningHit] = await Promise.all([
    teacherCourseAssignment(teacherId).catch(() => null),
    listBranchMaterials().catch(() => [] as BranchMaterialRecord[]),
    withTimeout(
      supabase.from("planning").select("id").eq("teacher_id", teacherId).limit(1),
    )
      .then(({ data }) => (data ?? []).length > 0)
      .catch(() => false),
  ]);

  // `listBranchMaterials()` returns every material of every class, so this is
  // the teacher's real assignment list, not just their own class's catalog.
  const seen = new Set<string>();
  const names: string[] = [];
  for (const material of materials) {
    if (material.teacherId !== teacherId) continue;
    const name = material.name.trim();
    const key = normalizeCourseName(name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }

  return {
    program: assignment?.program ?? "",
    training: assignment?.training ?? "",
    programId: assignment?.programId ?? "",
    trainingId: assignment?.trainingId ?? "",
    materials: names,
    hasAssignment: Boolean(
      (assignment?.program && assignment?.training) ||
        names.length > 0 ||
        planningHit,
    ),
  };
}

/**
 * Resolves the program/training FK targets for a course write. The logged-in
 * teacher's assignment (profile, else own courses) wins so the form can
 * never create a course outside the teacher's class; an edited course keeps
 * its original FKs when the teacher has no assignment; legacy text falls
 * back to the tables' matching rows (or NULL).
 */
async function courseTargetIds(
  record: TeacherCourseRecord,
): Promise<{ programId: string; trainingId: string }> {
  // The Add Course form already carries the class it showed the teacher, so
  // take those ids directly. Re-deriving them means several extra round-trips
  // (profile, programs, trainings, own courses) before the insert can start.
  if (isUuid(record.programId) && isUuid(record.trainingId)) {
    return { programId: record.programId, trainingId: record.trainingId };
  }
  const assignment = await teacherCourseAssignment(record.teacherId);
  if (isUuid(assignment.programId) && isUuid(assignment.trainingId)) {
    return {
      programId: assignment.programId,
      trainingId: assignment.trainingId,
    };
  }
  return resolveProgramTrainingIds(record.program, record.training);
}

export async function deleteTeacherCourse(id: string): Promise<boolean> {
  const { error } = await withTimeout(
    supabase.from("courses").delete().eq("id", id),
  );
  return !error;
}

/**
 * Students enrolled in any course this teacher teaches. A teacher owns a
 * course through `courses.teacher_id`; each course's program/training is
 * matched against the student's assignment (by FK ids, falling back to the
 * joined names when the ids are missing). Returns the teacher's own courses
 * plus the matched students so callers can distinguish "no courses yet".
 */
export async function classRosterForTeacher(
  teacherId: string,
): Promise<{ courses: TeacherCourseRecord[]; students: Student[] }> {
  const [students, ownCourses] = await Promise.all([
    listStudents(),
    listTeacherCourses({ teacherId }),
  ]);
  if (ownCourses.length === 0) return { courses: ownCourses, students: [] };

  const idPairs = new Set<string>();
  const namePairs = new Set<string>();
  for (const c of ownCourses) {
    if (c.programId && c.trainingId) idPairs.add(`${c.programId}:${c.trainingId}`);
    if (c.program && c.training) namePairs.add(`${c.program}:${c.training}`);
  }
  const studentsInClass = students.filter((s) => {
    if (s.programId && s.trainingId) {
      return idPairs.has(`${s.programId}:${s.trainingId}`);
    }
    return namePairs.has(`${s.program}:${s.training}`);
  });
  return { courses: ownCourses, students: studentsInClass };
}

const CLASS_NO_ASSIGNMENT =
  "Your profile has no assigned program or training yet, so there is no class to import. Ask the center to assign you one.";

const CLASS_OUT_OF_DOMAIN =
  "You can only import the class assigned to your profile.";

/**
 * Students enrolled in the ONE class the logged-in teacher is assigned to.
 *
 * The requested program/training are validated against
 * teacherCourseAssignment() before anything is read, so a stale or forged
 * selection is refused rather than silently widening the teacher's view. The
 * page only ever sends the locked values, which makes a mismatch a bug (or a
 * hand-rolled call) — it still fails closed.
 *
 * Reads through listStudents() rather than a narrowed PostgREST filter on
 * purpose: that is the only read that already applies the soft-delete filter
 * (and the in-memory trash fallback used when the live students table has no
 * is_deleted column), so a trashed student can never surface here.
 *
 * Matching follows the same rule as classRosterForTeacher: the FK pair when
 * the student row carries one, the resolved program/training names otherwise,
 * so a row whose program_id/training_id are NULL still matches.
 *
 * NOT a security boundary: every table is world-readable/writable to `anon`
 * (see the RLS block in schema.sql) and the role lives in a cookie, so this
 * guards the app's own UI, not the database.
 */
export async function importClassForTeacher(
  teacherId: string,
  requested: { programId?: string; trainingId?: string } = {},
): Promise<{ students: Student[]; program: string; training: string }> {
  const assignment = await teacherCourseAssignment(teacherId);
  if (!assignment.program || !assignment.training) {
    throw new Error(CLASS_NO_ASSIGNMENT);
  }
  if (
    (requested.programId && requested.programId !== assignment.programId) ||
    (requested.trainingId && requested.trainingId !== assignment.trainingId)
  ) {
    throw new Error(CLASS_OUT_OF_DOMAIN);
  }

  const hasIds = Boolean(assignment.programId && assignment.trainingId);
  const students = (await listStudents())
    .filter((s) =>
      hasIds && s.programId && s.trainingId
        ? s.programId === assignment.programId && s.trainingId === assignment.trainingId
        : (s.program ?? "") === assignment.program &&
          (s.training ?? "") === assignment.training,
    )
    .sort((a, b) => (a.fullName ?? "").localeCompare(b.fullName ?? ""));
  return {
    students,
    program: assignment.program,
    training: assignment.training,
  };
}

export interface TeacherAssignedClass {
  /** Branch id, or a synthetic planning id when no branch row exists. */
  id: string;
  /** CAP / BTP / BTS badge. Empty when the branch has no level. */
  level: BranchLevel | "";
  /** Class / branch display name, e.g. "Agent d'entrepôt". */
  name: string;
  /** Program code and training name, used for the track column fallback. */
  program: string;
  training: string;
  programId: string;
  trainingId: string;
  /** Materials (matières) this teacher teaches in this class. */
  materials: string[];
  /** Students enrolled in this class, alphabetically by name. */
  students: Student[];
}

const CLASS_LEVEL_ORDER: Record<string, number> = { CAP: 0, BTP: 1, BTS: 2 };

/** A student belongs to a class through the training FK, else the names. */
function studentInAssignedClass(
  student: Student,
  entry: TeacherAssignedClass,
): boolean {
  if (entry.trainingId && student.trainingId) {
    return entry.trainingId === student.trainingId;
  }
  const training = entry.training || entry.name;
  if (!training || !student.training) return false;
  if (!subjectNamesMatch(student.training, training)) return false;
  if (!entry.program || !student.program) return true;
  return subjectNamesMatch(student.program, entry.program);
}

/**
 * Every class the logged-in teacher is actually staffed in, with the materials
 * they teach there and the students enrolled.
 *
 * The source of truth is `branch_materials`: a row is the teacher's assignment
 * to one class, so only branches that own at least one of their materials are
 * returned — never another class of the same program. The teacher id is the
 * primary match; the joined teacher name is the fallback for legacy rows whose
 * `teacher_id` was never written. `planning` is a secondary source: a class
 * with a scheduled session for this teacher is included even when no
 * `branch_materials` row was duplicated for it, and its course becomes the
 * material tag. Planning rows for another teacher are ignored, and a planning
 * row that cannot be tied to a training/class is skipped rather than guessed.
 *
 * Classes are ordered CAP → BTP → BTS then by name so the page always opens on
 * the teacher's first assigned class deterministically.
 */
export async function teacherAssignedClasses(
  teacherId: string,
  teacherName = "",
): Promise<TeacherAssignedClass[]> {
  const [branches, materials, planning, students, trainings, programs] =
    await Promise.all([
      listBranches().catch(() => [] as BranchRecord[]),
      listBranchMaterials().catch(() => [] as BranchMaterialRecord[]),
      listPlanning().catch(() => [] as PlanningRecord[]),
      listStudents(),
      listTrainings().catch(() => [] as TrainingRow[]),
      listPrograms().catch(() => [] as ProgramRow[]),
    ]);

  const programCodeById = new Map(programs.map((p) => [p.id, p.code]));
  const trainingNameById = new Map(trainings.map((t) => [t.id, t.name]));
  const branchById = new Map(branches.map((b) => [b.id, b]));
  const teacherKey = normalizeCourseName(teacherName);

  const classes = new Map<string, TeacherAssignedClass>();

  const addMaterial = (entry: TeacherAssignedClass, name: string) => {
    const label = name.trim();
    const key = normalizeCourseName(label);
    if (!key) return;
    if (entry.materials.some((m) => normalizeCourseName(m) === key)) return;
    entry.materials.push(label);
  };

  const ensureBranch = (branch: BranchRecord): TeacherAssignedClass => {
    const existing = classes.get(branch.id);
    if (existing) return existing;
    const entry: TeacherAssignedClass = {
      id: branch.id,
      level: branch.level,
      name: branch.name,
      program: branch.programCode || programCodeById.get(branch.programId) || "",
      training: trainingNameById.get(branch.trainingId) ?? branch.name,
      programId: branch.programId,
      trainingId: branch.trainingId,
      materials: [],
      students: [],
    };
    classes.set(branch.id, entry);
    return entry;
  };

  // 1. Materials assigned to this teacher. The name fallback only matters for
  // legacy rows; a blank teacherName never matches everyone.
  for (const material of materials) {
    const matchesTeacher =
      material.teacherId === teacherId ||
      (Boolean(teacherKey) &&
        normalizeCourseName(material.teacherName) === teacherKey);
    if (!matchesTeacher) continue;
    const branch = branchById.get(material.branchId);
    if (!branch) continue;
    addMaterial(ensureBranch(branch), material.name);
  }

  // 2. Planning sessions as the secondary assignment source. A branch is
  // matched by training FK first, then by its class/training label; when no
  // branch row exists (optional branches schema) a synthetic class is built
  // from the training/program ids so the session is not lost.
  const findBranch = (session: PlanningRecord): BranchRecord | null => {
    if (session.trainingId) {
      const byId = branches.find((b) => b.trainingId === session.trainingId);
      if (byId) return byId;
    }
    const label = session.className?.trim();
    if (!label) return null;
    return (
      branches.find((b) => {
        const training = trainingNameById.get(b.trainingId) ?? "";
        return (
          subjectNamesMatch(b.name, label) ||
          (Boolean(training) && subjectNamesMatch(training, label))
        );
      }) ?? null
    );
  };

  for (const session of planning) {
    if (session.teacherId !== teacherId) continue;
    let entry: TeacherAssignedClass | null = null;
    const branch = findBranch(session);
    if (branch) {
      entry = ensureBranch(branch);
    } else if (session.trainingId || session.className?.trim()) {
      const key = session.trainingId
        ? `training:${session.trainingId}`
        : `label:${normalizeCourseName(session.className)}`;
      entry = classes.get(key) ?? null;
      if (!entry) {
        const program =
          (session.programId && programCodeById.get(session.programId)) || "";
        const training =
          (session.trainingId && trainingNameById.get(session.trainingId)) ||
          session.className?.trim() ||
          "";
        if (!training) continue;
        entry = {
          id: key,
          level: branchLevelOf(program),
          name: training,
          program,
          training,
          programId: session.programId ?? "",
          trainingId: session.trainingId ?? "",
          materials: [],
          students: [],
        };
        classes.set(key, entry);
      }
    }
    if (!entry) continue;
    addMaterial(entry, session.course ?? "");
  }

  // 3. Enrolled students, matched by training FK first so a renamed training
  // still resolves, then by the normalized names for legacy rows.
  for (const entry of classes.values()) {
    entry.students = students
      .filter((student) => studentInAssignedClass(student, entry))
      .sort((a, b) => (a.fullName ?? "").localeCompare(b.fullName ?? ""));
    entry.materials.sort((a, b) => a.localeCompare(b));
  }

  // A class only belongs on the teacher's page when at least one material of
  // the class is theirs. Planning sessions whose course is blank therefore drop
  // out instead of showing an empty class nobody assigned them.
  return [...classes.values()]
    .filter((entry) => entry.materials.length > 0)
    .sort((a, b) => {
      const level =
        (CLASS_LEVEL_ORDER[a.level] ?? 9) - (CLASS_LEVEL_ORDER[b.level] ?? 9);
      return level || a.name.localeCompare(b.name);
    });
}

/**
 * Whole-word ERP/SAP test: "ERP Consulting" and "SAP consulting" match, while a
 * material whose name merely contains those letters ("Enterprise Reporting")
 * does not. The material names are free text typed by the operator.
 */
function isErpSapMaterial(name: string | null | undefined): boolean {
  const key = normalizeCourseName(name);
  return /(^| )(erp|sap)( |$)/.test(key);
}

export interface TeacherExamClass extends TeacherAssignedClass {
  /** Materials of this class that name the teacher's ERP/SAP discipline. */
  examMaterials: string[];
}

/**
 * The classes the Create Exam picker may scope an exam to.
 *
 * A multi-class teacher (Lobna Ouertani teaches "ERP Consulting" in CAP, BTP
 * and BTS) must be able to say which class an exam belongs to, so the source is
 * `teacherAssignedClasses()` — `branch_materials` (teacher id, normalized-name
 * fallback) plus `planning` — never `teachers.program`/`training`, which are
 * NULL on live rows.
 *
 * The picker is narrowed to the classes where one of this teacher's ERP/SAP
 * materials is assigned: the ERP/SAP discipline is the one the operator staffs
 * across levels, and an exam stamped with the wrong level would leak into
 * another class's student portal. Teachers with no ERP/SAP material at all keep
 * every class they are staffed in, so the field is not dead for other
 * disciplines.
 *
 * Ordered CAP → BTP → BTS then by class name (inherited), so the first entry is
 * a stable default.
 */
export async function teacherExamClasses(
  teacherId: string,
  teacherName = "",
): Promise<TeacherExamClass[]> {
  const classes = await teacherAssignedClasses(teacherId, teacherName);
  const scoped = classes.map((entry) => ({
    ...entry,
    examMaterials: entry.materials.filter((name) => isErpSapMaterial(name)),
  }));
  const erpClasses = scoped.filter((entry) => entry.examMaterials.length > 0);
  return erpClasses.length > 0 ? erpClasses : scoped;
}

// ----------------------------------------------------------- course reviews
//
// Student star ratings and comments on a course. Append-only: a student may
// post more than one review and the course average spans all of them.
// `student_name` is snapshotted on insert (like the attendance log) so a
// renamed or trashed student never rewrites or breaks an existing review.

export interface CourseReview {
  id: string;
  courseId: string;
  studentId?: string;
  studentName?: string;
  rating: number;
  comment?: string;
  createdAt: string;
}

interface CourseReviewRow {
  id: string;
  course_id: string;
  student_id: string | null;
  student_name: string | null;
  rating: number;
  comment: string | null;
  created_at: string;
}

function reviewFromRow(row: CourseReviewRow): CourseReview {
  return {
    id: row.id,
    courseId: row.course_id,
    studentId: row.student_id ?? undefined,
    studentName: row.student_name ?? undefined,
    rating: row.rating,
    comment: row.comment ?? undefined,
    createdAt: row.created_at,
  };
}

/**
 * Every review on a course, newest first. Throws on a failed read so a broken
 * connection is not mistaken for a course with no reviews yet.
 */
export async function listCourseReviews(
  courseId: string,
): Promise<CourseReview[]> {
  if (!courseId) return [];
  const result = await rows<CourseReviewRow>(
    "course_reviews",
    {
      eq: { course_id: courseId },
      order: { column: "created_at", ascending: false },
    },
    "*",
  );
  return result.map(reviewFromRow);
}

/**
 * Posts a student's star rating and optional comment. Throws with the database
 * message so the caller can show it inline.
 */
export async function addCourseReview(input: {
  courseId: string;
  studentId: string;
  studentName: string;
  rating: number;
  comment?: string;
}): Promise<CourseReview> {
  const { data, error } = await withTimeout(
    supabase
      .from("course_reviews")
      .insert({
        course_id: input.courseId,
        student_id: input.studentId || null,
        student_name: input.studentName || null,
        rating: input.rating,
        comment: input.comment?.trim() ? input.comment.trim() : null,
      })
      .select("*")
      .single(),
  );
  if (error) throw new Error(error.message);
  return reviewFromRow(data as CourseReviewRow);
}

// ------------------------------------------------------------- teacher names
//
// courses.teacher_id is a bare uuid with no foreign key to teachers(id), so
// PostgREST cannot embed the name (a to-one select needs a declared
// relationship). Resolve the names in a second, batched query instead.

/** teacherId -> full name, for the ids that matched a teacher. */
export async function teacherNamesByIds(
  ids: string[],
): Promise<Record<string, string>> {
  const unique = Array.from(new Set(ids.filter(Boolean)));
  if (unique.length === 0) return {};
  const { data, error } = await withTimeout(
    supabase
      .from("teachers")
      .select("id, full_name")
      .in("id", unique),
  );
  if (error) throw new Error(error.message);
  const names: Record<string, string> = {};
  for (const row of (data ?? []) as { id: string; full_name: string }[]) {
    names[row.id] = row.full_name;
  }
  return names;
}

// ------------------------------------------------------------------ exams

interface ExamRow {
  id: string;
  teacher_id: string;
  program: string;
  training: string;
  title: string;
  date: string;
  type: string | null;
  duration: string | null;
  semester?: string | null;
  file_name: string | null;
  attachment_url?: string | null;
  // Optional class scope written by the Create Exam class picker (see
  // supabase/exams-class-migration.sql). `select *` returns whatever exists, so
  // reading them cannot break a query; they are only written when probed.
  branch_id?: string | null;
  program_id?: string | null;
  training_id?: string | null;
  // Optional matière links some databases carry (the app itself never writes
  // them). `select *` returns whatever exists, so reading them cannot break a
  // query; they are only ever used as a hint for the matière of an exam.
  // `course` is deliberately ignored: it holds a course title, not a matière.
  subject?: string | null;
  material?: string | null;
}

function examFromRow(row: ExamRow): ExamRecord {
  return {
    id: row.id,
    teacherId: row.teacher_id,
    program: row.program,
    training: row.training,
    title: row.title,
    date: row.date,
    type: row.type ?? undefined,
    duration: row.duration ?? undefined,
    semester: row.semester ?? undefined,
    subject: (row.subject ?? row.material) || undefined,
    branchId: row.branch_id ?? undefined,
    programId: row.program_id ?? undefined,
    trainingId: row.training_id ?? undefined,
    attachment: row.file_name ?? undefined,
    attachmentUrl: row.attachment_url ?? undefined,
  };
}

// ------------------------------------------------------- exam attachments
// Attachments live in the public `exam` Storage bucket; exams.attachment_url
// holds the public URL. Both are newer than the table, so probe once and fail
// with a migration hint instead of a raw PostgREST/Storage error.

const EXAM_ATTACHMENT_BUCKET = "exam"; // bucket ids are lower-case and case-sensitive
const EXAM_UPLOAD_TIMEOUT_MS = 15_000;
const EXAM_UPLOAD_TIMEOUT_MESSAGE =
  "Uploading the exam PDF took longer than 15 seconds. Check your connection and try again.";
const EXAM_ATTACHMENT_MISSING =
  "Exam attachments are not set up yet. Run supabase/exam-attachment-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let examAttachmentColumnPromise: Promise<boolean> | null = null;

function hasExamAttachmentColumn(): Promise<boolean> {
  if (!examAttachmentColumnPromise) {
    examAttachmentColumnPromise = hasColumn("exams", "attachment_url");
  }
  return examAttachmentColumnPromise;
}

/** Uploads an exam PDF to the public `exam` bucket and returns its URL. */
export async function uploadExamAttachment(
  file: File,
  teacherId: string,
): Promise<string> {
  if (!(await hasExamAttachmentColumn())) {
    throw new Error(EXAM_ATTACHMENT_MISSING);
  }

  // "Résumé final (v2).pdf" -> "1700000000000-R_sum_final_v2.pdf".
  const safe =
    file.name
      .replace(/\s+/g, "_")
      .replace(/[^a-zA-Z0-9._-]/g, "")
      .replace(/^[._-]+|[._-]+$/g, "") || "attachment.pdf";
  const filePath = `teacher-${teacherId}/${Date.now()}-${safe}`;

  try {
    const { error } = await withTimeout(
      supabase.storage.from(EXAM_ATTACHMENT_BUCKET).upload(filePath, file, {
        cacheControl: "3600",
        contentType: file.type || "application/pdf",
        upsert: true,
      }),
      EXAM_UPLOAD_TIMEOUT_MS,
    );
    if (error) {
      throw new Error(
        `Exam attachment upload failed: ${error.message}. ` +
          `Make sure the public "exam" bucket exists (run supabase/exam-attachment-migration.sql).`,
      );
    }
  } catch (error) {
    // withTimeout rejects with a generic message; make the upload case explicit.
    if (error instanceof Error && /timed out/i.test(error.message)) {
      throw new Error(EXAM_UPLOAD_TIMEOUT_MESSAGE);
    }
    throw error;
  }

  return supabase.storage
    .from(EXAM_ATTACHMENT_BUCKET)
    .getPublicUrl(filePath).data.publicUrl;
}

export async function listExams(): Promise<ExamRecord[]> {
  return (await rows<ExamRow>("exams")).map(examFromRow);
}

/**
 * Exams for one class, filtered in the database.
 *
 * `exams` has no program_id: the teacher's class is snapshotted into the text
 * columns `program` (the programs.code, e.g. "BTS") and `training` (the
 * trainings.name) when the exam is created (see CreateExamView). Both must
 * match, otherwise a student would see every exam of their program even when
 * it belongs to another training.
 */
export async function listExamsForStudent(
  program: string,
  training: string,
): Promise<ExamRecord[]> {
  if (!program || !training) return [];
  return (
    await rows<ExamRow>("exams", {
      eq: { program, training },
      order: { column: "date", ascending: false },
    })
  ).map(examFromRow);
}

/**
 * Everything the student's exams page needs for one class.
 *
 * Exams are class snapshots (`program` + `training` text), which is enough for
 * the class's own teachers but hides the transverse modules: an English or
 * Warehouse & Logistics teacher usually stamps their own specialization on the
 * row, or leaves the snapshot blank. So an exam is also visible when its teacher
 * holds a material of the student's branch in `branch_materials` — exactly the
 * assignment the class file and My Class page read.
 *
 * Each exam is tagged with the matières it belongs to: a stored subject wins,
 * otherwise the materials of its teacher. `materials` is the class catalog
 * (branch materials merged with any distinct exam subjects, alias-deduped) so
 * the page can list every matière even when it has no exam yet.
 */
export interface StudentExamEntry extends ExamRecord {
  /** Matières of the class this exam belongs to; empty when unresolved. */
  materials: string[];
}

export interface StudentExamFeed {
  exams: StudentExamEntry[];
  /** Alias-deduped matières of the class, alphabetically sorted. */
  materials: string[];
}

export interface StudentExamScope {
  program: string;
  training: string;
  programId?: string;
  trainingId?: string;
}

interface StudentClassMaterials {
  branchMaterials: BranchMaterialRecord[];
  /** Matières the class's teachers are assigned to in `branch_materials`. */
  teacherIds: Set<string>;
  /** Teacher id -> ids of the branches they are staffed in. */
  teacherBranches: Map<string, Set<string>>;
  /** Every known branch, used to resolve an exam's class snapshot. */
  branches: BranchRecord[];
}

/**
 * The `branch_materials` catalog of the student's class. Both the FK and the
 * normalized training name are tried, because legacy branches often have no
 * training_id; a catalog that cannot be read only means no transverse exams.
 * The full material table is read once: the student's class slice and the
 * teacher -> branch map used to keep multi-class exams scoped come from it.
 * `planning` is the secondary staffing source, exactly like
 * `teacherAssignedClasses()`, so a class a teacher only has timetable sessions
 * in still counts as theirs when deciding whether an exam is class-scoped.
 */
async function resolveStudentClassMaterials(
  scope: StudentExamScope,
): Promise<StudentClassMaterials> {
  const training = scope.training?.trim() ?? "";
  const trainingKey = normalizeCourseName(training);

  const [branches, allMaterials, planning] = await Promise.all([
    listBranches().catch(() => [] as BranchRecord[]),
    listBranchMaterials().catch(() => [] as BranchMaterialRecord[]),
    listPlanning().catch(() => [] as PlanningRecord[]),
  ]);
  const branch =
    branches.find(
      (candidate) =>
        (Boolean(scope.trainingId) &&
          candidate.trainingId === scope.trainingId) ||
        (Boolean(trainingKey) &&
          subjectNamesMatch(candidate.name, training) &&
          (!scope.programId ||
            !candidate.programId ||
            candidate.programId === scope.programId)),
    ) ?? null;
  const branchMaterials = branch
    ? allMaterials.filter((material) => material.branchId === branch.id)
    : [];
  const teacherIds = new Set(
    branchMaterials
      .map((material) => material.teacherId)
      .filter((id): id is string => Boolean(id)),
  );

  const teacherBranches = new Map<string, Set<string>>();
  const addTeacherBranch = (teacherId: string | null, branchId: string) => {
    if (!teacherId) return;
    const assigned = teacherBranches.get(teacherId) ?? new Set<string>();
    assigned.add(branchId);
    teacherBranches.set(teacherId, assigned);
  };
  for (const material of allMaterials) {
    addTeacherBranch(material.teacherId, material.branchId);
  }
  // Planning sessions only carry a class label (legacy rows have no
  // training_id), so the branch is matched by training FK then by name.
  for (const session of planning) {
    if (!session.teacherId) continue;
    const label = session.className?.trim() ?? "";
    const sessionBranch =
      (session.trainingId
        ? branches.find(
            (candidate) => candidate.trainingId === session.trainingId,
          )
        : undefined) ??
      (label
        ? branches.find((candidate) =>
            subjectNamesMatch(candidate.name, label),
          )
        : undefined);
    if (sessionBranch) addTeacherBranch(session.teacherId, sessionBranch.id);
  }

  return { branchMaterials, teacherIds, teacherBranches, branches };
}

/**
 * True when the exam names one of its teacher's own classes. A teacher staffed
 * in several branches (ERP/SAP is taught in CAP, BTP and BTS) must not leak a
 * CAP exam into the other levels, so a class snapshot that resolves to one of
 * their branches is authoritative. Rows whose snapshot names no assigned branch
 * (blank, or a legacy profile-level class) keep the transverse fallback.
 */
function examNamesAssignedClass(
  exam: ExamRecord,
  branches: BranchRecord[],
  teacherBranches: Map<string, Set<string>>,
): boolean {
  if (!exam.teacherId) return false;
  const assigned = teacherBranches.get(exam.teacherId);
  if (!assigned || assigned.size === 0) return false;
  const snapshot = branches.find(
    (candidate) =>
      (Boolean(exam.trainingId) && candidate.trainingId === exam.trainingId) ||
      (Boolean(exam.training?.trim()) &&
        subjectNamesMatch(candidate.name, exam.training)),
  );
  return Boolean(snapshot && assigned.has(snapshot.id));
}

/**
 * Tags each exam with the matières of the class it belongs to, and returns the
 * class's matière catalog: the branch list is authoritative, distinct exam
 * subjects are merged in so a module that only exists on an exam row is still
 * offered. Shared by the exams page and the exam-scores page so both list and
 * filter matières identically.
 */
function tagExamsWithMaterials(
  exams: ExamRecord[],
  { branchMaterials, teacherIds }: StudentClassMaterials,
): StudentExamFeed {
  const catalog = new Map<string, string>();
  const addMaterial = (name: string | undefined) => {
    const label = (name ?? "").trim();
    const key = subjectAliasKey(label);
    if (!key || catalog.has(key)) return;
    catalog.set(key, label);
  };
  for (const material of branchMaterials) addMaterial(material.name);
  for (const exam of exams) addMaterial(exam.subject);

  const materials = [...catalog.values()].sort((a, b) => a.localeCompare(b));

  const tagged: StudentExamEntry[] = exams.map((exam) => {
    const found = new Set<string>();
    const explicit = exam.subject?.trim();
    // 1. The exam's own subject/material tag, when the row carries one.
    if (explicit) {
      for (const label of materials) {
        if (subjectNamesMatch(label, explicit)) found.add(label);
      }
    }
    // 2. Otherwise the materials this exam's teacher is assigned in the class.
    if (
      found.size === 0 &&
      Boolean(exam.teacherId) &&
      teacherIds.has(exam.teacherId)
    ) {
      for (const material of branchMaterials) {
        if (material.teacherId !== exam.teacherId) continue;
        found.add(
          materials.find((label) => subjectNamesMatch(label, material.name)) ??
            material.name,
        );
      }
    }
    return { ...exam, materials: [...found] };
  });

  return { exams: tagged, materials };
}

export async function listExamsForStudentClass(
  scope: StudentExamScope,
): Promise<StudentExamFeed> {
  const program = scope.program?.trim() ?? "";
  const training = scope.training?.trim() ?? "";

  const classMaterials = await resolveStudentClassMaterials(scope);

  const allExams = await listExams();
  const visible = allExams.filter((exam) => {
    // Same class by normalized name (containment allowed, so a "BTS · …"
    // snapshot still matches its bare training). Byte-exact comparison used to
    // hide exams whose snapshot was spelled differently. A blank program on a
    // legacy row never blocks the training match.
    const sameClass =
      subjectNamesMatch(exam.training, training) &&
      (!exam.program?.trim() ||
        !program ||
        subjectNamesMatch(exam.program, program));
    // Newer rows also carry the class FK, so a renamed training still resolves.
    const sameTrainingById =
      Boolean(scope.trainingId) &&
      Boolean(exam.trainingId) &&
      exam.trainingId === scope.trainingId;
    if (sameClass || sameTrainingById) return true;
    // An exam that names another of its teacher's classes belongs to that
    // class only. A teacher staffed in several branches (ERP/SAP is taught in
    // CAP, BTP and BTS) must not leak a CAP exam into the other levels.
    if (
      examNamesAssignedClass(
        exam,
        classMaterials.branches,
        classMaterials.teacherBranches,
      )
    ) {
      return false;
    }
    // A blank or legacy snapshot keeps the transverse fallback: an English or
    // logistics teacher's exam stays visible to every class they teach.
    return Boolean(exam.teacherId) && classMaterials.teacherIds.has(exam.teacherId);
  });

  return tagExamsWithMaterials(visible, classMaterials);
}

/**
 * The exams behind the student's grades, tagged with the matières of their
 * class. Grades are the only rows that matter here, so unlike the exams page
 * nothing is filtered out by class snapshot — a graded exam always keeps its
 * score, even when its program/training text drifted.
 */
export async function listExamsForStudentScores(
  ids: string[],
  scope: StudentExamScope,
): Promise<StudentExamFeed> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return { exams: [], materials: [] };

  const [classMaterials, exams] = await Promise.all([
    resolveStudentClassMaterials(scope),
    listExamsByIds(unique),
  ]);

  return tagExamsWithMaterials(exams, classMaterials);
}

/** Loads the exams behind a set of grade rows (grades carry no FK to exams). */
export async function listExamsByIds(ids: string[]): Promise<ExamRecord[]> {
  const unique = [...new Set(ids.filter(Boolean))];
  if (unique.length === 0) return [];
  const { data, error } = await withTimeout(
    supabase.from("exams").select("*").in("id", unique),
  );
  if (error) throw new Error(error.message);
  return (data ?? []).map((row) => examFromRow(row as ExamRow));
}

// `semester` was added after the table shipped. Reading is safe (`rows` uses
// select *), but PostgREST rejects an unknown column in a write, so probe once
// and fail with a migration hint instead of a raw schema error.
const EXAM_SEMESTER_MISSING =
  "The exam semester field is not set up yet. Run supabase/exams-semester-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let examSemesterColumnPromise: Promise<boolean> | null = null;

function hasExamSemesterColumn(): Promise<boolean> {
  if (!examSemesterColumnPromise) {
    examSemesterColumnPromise = hasColumn("exams", "semester");
  }
  return examSemesterColumnPromise;
}

// The class picker additionally stores the chosen branch and its FK snapshots
// (see supabase/exams-class-migration.sql). These columns are optional: the
// program/training text snapshot already scopes the exam for students, so a
// database without them keeps working — only the ids and the matière tag are
// omitted. Probed once and cached like every other optional column.
interface ExamClassColumns {
  /** True when branch_id + program_id + training_id all exist. */
  classIds: boolean;
  /** True when exams.subject exists. */
  subject: boolean;
}

let examClassColumnsPromise: Promise<ExamClassColumns> | null = null;

function examClassColumns(): Promise<ExamClassColumns> {
  if (!examClassColumnsPromise) {
    examClassColumnsPromise = Promise.all([
      hasColumn("exams", "branch_id"),
      hasColumn("exams", "program_id"),
      hasColumn("exams", "training_id"),
      hasColumn("exams", "subject"),
    ])
      .then(([branchId, programId, trainingId, subject]) => ({
        classIds: branchId && programId && trainingId,
        subject,
      }))
      .catch(() => ({ classIds: false, subject: false }));
  }
  return examClassColumnsPromise;
}

export async function upsertExam(exam: ExamRecord): Promise<void> {
  let attachmentUrl: string | undefined;
  if (exam.attachmentUrl !== undefined) {
    if (!(await hasExamAttachmentColumn())) {
      throw new Error(EXAM_ATTACHMENT_MISSING);
    }
    attachmentUrl = exam.attachmentUrl;
  }

  // Omitted on databases that have not run the migration yet, so saves that
  // do not touch the semester keep working there.
  if (exam.semester !== undefined && !(await hasExamSemesterColumn())) {
    throw new Error(EXAM_SEMESTER_MISSING);
  }

  const classColumns = await examClassColumns();

  const { error } = await withTimeout(
    supabase
      .from("exams")
      .upsert(
        {
          id: exam.id,
          teacher_id: exam.teacherId,
          program: exam.program,
          training: exam.training,
          title: exam.title,
          date: exam.date,
          type: exam.type ?? null,
          duration: exam.duration ?? null,
          ...(exam.semester !== undefined ? { semester: exam.semester } : {}),
          ...(classColumns.classIds
            ? {
                // Synthetic planning ids ("training:…") are not UUIDs; the text
                // snapshot still scopes those exams, so only real branch ids
                // are written to the uuid columns.
                branch_id: isUuid(exam.branchId) ? exam.branchId : null,
                program_id: isUuid(exam.programId) ? exam.programId : null,
                training_id: isUuid(exam.trainingId) ? exam.trainingId : null,
              }
            : {}),
          ...(classColumns.subject && exam.subject !== undefined
            ? { subject: exam.subject }
            : {}),
          file_name: exam.attachment ?? null,
          // Omitted on databases that have not run the migration yet, so
          // exam saves without an attachment keep working there.
          ...(attachmentUrl !== undefined
            ? { attachment_url: attachmentUrl }
            : {}),
        },
        { onConflict: "id" },
      ),
  );
  if (error) throw new Error(error.message);
}

/** Deletes an exam together with its recorded grades. */
export async function deleteExamCascade(examId: string): Promise<void> {
  const { error: gradesError } = await withTimeout(
    supabase.from("grades").delete().eq("exam_id", examId),
  );
  if (gradesError) throw new Error(gradesError.message);
  const { error } = await withTimeout(
    supabase.from("exams").delete().eq("id", examId),
  );
  if (error) throw new Error(error.message);
}

// ----------------------------------------------------------------- grades

interface GradeRow {
  id: string;
  exam_id: string;
  student_id: string;
  score: number;
}

function gradeFromRow(row: GradeRow): GradeRecord {
  return {
    id: row.id,
    examId: row.exam_id,
    studentId: row.student_id,
    score: Number(row.score),
  };
}

/** Exactly what `gradeFromRow()` reads; `created_at` is never used. */
const GRADE_COLUMNS = "id,exam_id,student_id,score";

export async function listGrades(): Promise<GradeRecord[]> {
  return (
    await rows<GradeRow>("grades", undefined, GRADE_COLUMNS)
  ).map(gradeFromRow);
}

/**
 * One exam's recorded scores, filtered in the database. The grading page reads
 * a single exam at a time, so it must not pull the whole `grades` table.
 */
export async function listGradesForExam(
  examId: string,
): Promise<GradeRecord[]> {
  if (!examId) return [];
  return (
    await rows<GradeRow>(
      "grades",
      { eq: { exam_id: examId } },
      GRADE_COLUMNS,
    )
  ).map(gradeFromRow);
}

/** The signed-in student's own grades, filtered in the database. */
export async function listStudentGrades(
  studentId: string,
): Promise<GradeRecord[]> {
  if (!studentId) return [];
  return (
    await rows<GradeRow>(
      "grades",
      { eq: { student_id: studentId } },
      GRADE_COLUMNS,
    )
  ).map(gradeFromRow);
}

export async function countGradesForExam(examId: string): Promise<number> {
  const { count, error } = await withTimeout(
    supabase
      .from("grades")
      .select("id", { count: "exact", head: true })
      .eq("exam_id", examId),
  );
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/**
 * Writes the score matrix of one exam: every `(exam_id, student_id)` pair is
 * scoped to the exam, and a blank input in the grades table simply omits the
 * student, which clears their grade.
 *
 * `studentIds` is the roster that was just on screen. Passing it keeps the
 * rewrite inside that roster: a grade recorded for a student of another class
 * (or a stale row from a previous roster) is left untouched instead of being
 * silently deleted. Omitting it keeps the old "replace every grade of the
 * exam" behaviour. `grades` has no unique `(exam_id, student_id)` constraint on
 * live databases, so this is a delete-then-insert rather than an upsert.
 */
export async function saveGradesForExam(
  examId: string,
  scores: { studentId: string; score: number }[],
  studentIds?: readonly string[],
): Promise<void> {
  const scoped =
    studentIds && studentIds.length > 0
      ? supabase.from("grades").delete().eq("exam_id", examId).in(
          "student_id",
          [...studentIds],
        )
      : supabase.from("grades").delete().eq("exam_id", examId);
  const { error: deleteError } = await withTimeout(scoped);
  if (deleteError) throw new Error(deleteError.message);
  if (scores.length === 0) return;
  const { error } = await withTimeout(
    supabase.from("grades").insert(
      scores.map((s) => ({
        exam_id: examId,
        student_id: s.studentId,
        score: s.score,
      })),
    ),
  );
  if (error) throw new Error(error.message);
}

// ----------------------------------------------------------- publications

interface PublicationRow {
  id: string;
  title: string;
  message: string;
  recipients: string[];
  sent_at: string | null;
  is_deleted?: boolean;
  deleted_at?: string | null;
  type?: string | null;
}

function publicationFromRow(row: PublicationRow): Publication {
  const t = row.type as unknown;
  let type: Publication["type"] = "info";
  if (t === "urgent" || t === "warning" || t === "info") {
    type = t;
  } else {
    type = "info";
  }
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    recipients: (row.recipients as Publication["recipients"]) || [],
    createdAt: row.sent_at ?? "",
    type,
  };
}

export async function listPublications(): Promise<Publication[]> {
  const capabilities = await generalTrashCapabilities();
  const { data, error } = capabilities.publications
    ? await withTimeout(
        supabase
          .from("publications")
          .select("*")
          .or("is_deleted.is.false,is_deleted.is.null")
          .order("sent_at", { ascending: false }),
      )
    : await withTimeout(
        supabase
          .from("publications")
          .select("*")
          .order("sent_at", { ascending: false }),
      );
  if (error) throw new Error(error.message);
  let rowsArr = (data ?? []).map((row) =>
    publicationFromRow(row as PublicationRow),
  );
  if (!capabilities.publications) {
    rowsArr = rowsArr.filter(
      (p) => !localGeneralTrashDeletedAt.has(generalTrashKey("publications", p.id)),
    );
  }
  return rowsArr;
}

/**
 * Probed once: `type` is newer than the publications table, so a deployment
 * created before it is expected. The read path tolerates its absence
 * (publicationFromRow defaults to "info"), but an INSERT naming a missing
 * column is rejected by PostgREST, so the write checks first.
 */
let publicationsTypeColumnPromise: Promise<boolean> | null = null;

function hasPublicationsTypeColumn(): Promise<boolean> {
  if (!publicationsTypeColumnPromise) {
    publicationsTypeColumnPromise = hasColumn("publications", "type").catch(
      () => false,
    );
  }
  return publicationsTypeColumnPromise;
}

export async function insertPublication(
  publication: Publication,
): Promise<Publication> {
  const payload: Record<string, unknown> = {
    id: publication.id,
    title: publication.title,
    message: publication.message,
    recipients: publication.recipients,
    sent_at: publication.createdAt,
  };
  if (await hasPublicationsTypeColumn()) {
    payload.type = publication.type ?? "info";
  }
  const { data, error } = await withTimeout(
    supabase.from("publications").insert(payload).select().single(),
  );
  if (error) throw new Error(error.message);
  return publicationFromRow(data as PublicationRow);
}

/**
 * Updates an existing publication's editable fields. `type` is only written
 * when the column exists (see hasPublicationsTypeColumn). Throws so the
 * caller can surface the message in the edit dialog.
 */
export async function updatePublication(
  id: string,
  values: Pick<Publication, "title" | "message" | "recipients" | "type">,
): Promise<Publication> {
  const payload: Record<string, unknown> = {
    title: values.title,
    message: values.message,
    recipients: values.recipients,
  };
  if (await hasPublicationsTypeColumn()) {
    payload.type = values.type ?? "info";
  }
  const { data, error } = await withTimeout(
    supabase.from("publications").update(payload).eq("id", id).select().single(),
  );
  if (error) throw new Error(error.message);
  return publicationFromRow(data as PublicationRow);
}

/** Permanent delete: destroys the publication immediately (Trash page). */
export async function hardDeletePublication(id: string): Promise<void> {
  const { error } = await withTimeout(
    supabase.from("publications").delete().eq("id", id),
  );
  if (error) throw new Error(error.message);
}

/** Soft-deletes: moves the publication to the general Trash when possible. */
export async function softDeletePublication(id: string): Promise<void> {
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.publications) {
    localGeneralTrashDeletedAt.set(
      generalTrashKey("publications", id),
      new Date().toISOString(),
    );
    return;
  }
  const { error } = await withTimeout(
    supabase
      .from("publications")
      .update({ is_deleted: true, deleted_at: new Date().toISOString() })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

/** Restores a trashed publication back to the active list. */
export async function restorePublication(id: string): Promise<void> {
  const capabilities = await generalTrashCapabilities();
  if (!capabilities.publications) {
    localGeneralTrashDeletedAt.delete(generalTrashKey("publications", id));
    return;
  }
  const { error } = await withTimeout(
    supabase
      .from("publications")
      .update({ is_deleted: false, deleted_at: null })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

// ------------------------------------------------------------------ events
//
// Rich events / publications created from the admin panel. This is NOT the
// `publications` table (that one is a broadcast message to recipients).
//
// `events` is a newer table than the rest of the schema, so its presence is
// probed once at runtime and every read reports a readable error when it is
// missing, rather than the page failing with an opaque 404 - same capability
// probing idea as hasColumn()/generalTrashCapabilities().

/** The five kinds of event the form offers. Stored as free text. */
export const EVENT_TYPES = [
  "Hackathon",
  "Event",
  "Publication",
  "New Training",
  "Certification",
] as const;

export type EventType = (typeof EVENT_TYPES)[number];

/** The Storage bucket that holds event cover images. */
const EVENT_COVERS_BUCKET = "event-covers";

/** The Storage bucket that holds the center logo (id is case-sensitive). */
const CENTER_LOGO_BUCKET = "Logo";

/** A partner on an event: a readable label and the page it links to. */
export interface EventPartner {
  name: string;
  /** http(s) URL, or "" when the partner has no page yet. */
  link: string;
}

export interface AppEvent {
  id: string;
  title: string;
  type: string;
  description: string;
  /** ISO date (yyyy-mm-dd) or "" when not set. */
  startsOn: string;
  endsOn: string;
  /** 24h "HH:mm" or "" when not set. */
  eventTime: string;
  location?: string;
  partners: EventPartner[];
  giftsAwards: string;
  /** Teacher ids. Names are resolved by the page, never stored. */
  organizers: string[];
  /** Student ids. Names are resolved by the page, never stored. */
  members: string[];
  /**
   * Ids of people who pressed "Join" in the teacher portal. Empty on a
   * deployment whose `events` table predates the column; the writes below
   * refuse in that case rather than sending a column PostgREST would reject.
   */
  attendees: string[];
  /** External registration form URL, empty when the event has no link. */
  registrationUrl?: string;
  coverUrl: string;
  createdAt: string;
}

interface EventRow {
  id: string;
  title: string | null;
  type: string | null;
  description: string | null;
  starts_on: string | null;
  ends_on: string | null;
  event_time: string | null;
  location?: string | null;
  partners: unknown;
  gifts_awards: string | null;
  organizers: string[] | null;
  members: string[] | null;
  /** Absent on deployments created before the column was added. */
  attendees?: string[] | null;
  /** Absent on deployments before the external registration migration. */
  registration_url?: string | null;
  cover_url: string | null;
  created_at: string | null;
}

const EVENTS_MISSING =
  'The "events" table was not found. Create it by running the events block in supabase/schema.sql (table, "event-covers" bucket and its RLS policies).';

/** Keeps only string entries; PostgREST hands back null for an absent array. */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * Normalises the stored `partners` jsonb into {name, link} pairs.
 *
 * Three shapes can reach here: the current array of objects, a legacy array of
 * plain strings (from the original text[] column, cast to jsonb), and junk.
 * A legacy string is filed under `link` when it looks like a URL and under
 * `name` otherwise, so an old row reads sensibly instead of erroring. Entries
 * with nothing in either field are dropped, and both fields are trimmed.
 */
export function toPartnerArray(value: unknown): EventPartner[] {
  const raw: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? safeParseJsonArray(value)
      : [];
  const partners: EventPartner[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const text = item.trim();
      if (!text) continue;
      partners.push(
        /^https?:\/\//i.test(text) ? { name: "", link: text } : { name: text, link: "" },
      );
      continue;
    }
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name.trim() : "";
      const link = typeof record.link === "string" ? record.link.trim() : "";
      if (!name && !link) continue;
      partners.push({ name, link });
    }
  }
  return partners;
}

/** Parses a JSON array, tolerating the double-encoded values PostgREST can return. */
function safeParseJsonArray(value: string): unknown[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
    if (typeof parsed === "string") return safeParseJsonArray(parsed);
  } catch {
    // Not JSON at all: fall through and treat it as a single value.
  }
  return [value];
}

function eventFromRow(row: EventRow): AppEvent {
  return {
    id: row.id,
    title: row.title ?? "",
    type: row.type ?? "Event",
    description: row.description ?? "",
    startsOn: row.starts_on ?? "",
    endsOn: row.ends_on ?? "",
    eventTime: row.event_time ?? "",
    location: row.location ?? "",
    partners: toPartnerArray(row.partners),
    giftsAwards: row.gifts_awards ?? "",
    organizers: toStringArray(row.organizers),
    members: toStringArray(row.members),
    attendees: toStringArray(row.attendees),
    registrationUrl: row.registration_url ?? "",
    coverUrl: row.cover_url ?? "",
    createdAt: row.created_at ?? "",
  };
}

let eventsTablePromise: Promise<boolean> | null = null;
let eventsLocationPromise: Promise<boolean> | null = null;
let eventsRegistrationUrlPromise: Promise<boolean> | null = null;

async function hasEventsLocationColumn(): Promise<boolean> {
  if (!eventsLocationPromise) {
    eventsLocationPromise = hasColumn("events", "location");
  }
  return eventsLocationPromise;
}

const EVENTS_REGISTRATION_URL_MISSING =
  'The "events" table has no "registration_url" column. Add it by running supabase/events-registration-link-migration.sql.';

async function hasEventsRegistrationUrlColumn(): Promise<boolean> {
  if (!eventsRegistrationUrlPromise) {
    eventsRegistrationUrlPromise = hasColumn("events", "registration_url").catch(
      () => false,
    );
  }
  return eventsRegistrationUrlPromise;
}

/** Probed once: a missing table is the common case until the SQL is applied. */
async function hasEventsTable(): Promise<boolean> {
  if (!eventsTablePromise) {
    eventsTablePromise = withTimeout(
      supabase.from("events").select("id").limit(1),
      PROBE_TIMEOUT_MS,
    )
      .then(({ error }) => !error)
      .catch(() => false);
  }
  return eventsTablePromise;
}

/** Every active event, newest first. Throws a readable error if not applied. */
export async function listEvents(): Promise<AppEvent[]> {
  if (!(await hasEventsTable())) throw new Error(EVENTS_MISSING);
  const { data, error } = await withTimeout(
    supabase
      .from("events")
      .select("*")
      .or("is_deleted.is.false,is_deleted.is.null")
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as EventRow[]).map(eventFromRow);
}

/**
 * Inserts a new event, or updates the existing one when `id` is given. Arrays
 * are always sent (never omitted) so clearing the partners or participants of
 * an existing event persists instead of leaving the old values behind.
 *
 * `attendees` is excluded from the accepted shape on purpose: RSVPs are owned
 * by the teacher portal's Join button, so the operator form is structurally
 * unable to overwrite them.
 */
export async function saveEvent(
  values: Omit<AppEvent, "id" | "createdAt" | "attendees">,
  id?: string,
): Promise<AppEvent> {
  if (!(await hasEventsTable())) throw new Error(EVENTS_MISSING);
  const hasLocation = await hasEventsLocationColumn();
  const hasRegistrationUrl = await hasEventsRegistrationUrlColumn();
  const registrationUrl = values.registrationUrl?.trim() ?? "";
  if (registrationUrl && !hasRegistrationUrl) {
    throw new Error(EVENTS_REGISTRATION_URL_MISSING);
  }
  const payload: Record<string, unknown> = {
    title: values.title,
    type: values.type,
    description: values.description || null,
    starts_on: values.startsOn || null,
    ends_on: values.endsOn || null,
    event_time: values.eventTime || null,
    partners: values.partners,
    gifts_awards: values.giftsAwards || null,
    organizers: values.organizers,
    members: values.members,
    cover_url: values.coverUrl || null,
  };
  if (hasLocation) {
    payload.location = values.location || null;
  }
  if (hasRegistrationUrl && values.registrationUrl !== undefined) {
    payload.registration_url = registrationUrl || null;
  }

  const query = id
    ? supabase.from("events").update(payload).eq("id", id).select("*").single()
    : supabase
        .from("events")
        .insert({ ...payload, is_deleted: false })
        .select("*")
        .single();
  const { data, error } = await withTimeout(query);
  if (error) throw new Error(error.message);
  return eventFromRow(data as EventRow);
}

/** Soft delete, matching the rest of the app: the row stays recoverable in SQL. */
export async function softDeleteEvent(id: string): Promise<void> {
  if (!(await hasEventsTable())) throw new Error(EVENTS_MISSING);
  const { error } = await withTimeout(
    supabase
      .from("events")
      .update({ is_deleted: true, deleted_at: new Date().toISOString() })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

const EVENTS_ATTENDEES_MISSING =
  'The "events" table has no "attendees" column, so joining an event is not available. Add it by running the events block in supabase/schema.sql.';

let eventsAttendeesPromise: Promise<boolean> | null = null;

/**
 * Probed once, like hasEventsTable(): `attendees` is newer than the table, so
 * a deployment that predates it is expected. Reading is safe either way
 * (listEvents selects *, so a missing column just arrives as undefined and
 * eventFromRow yields []), but an UPDATE naming the column is rejected by
 * PostgREST, so the writes below must check first.
 */
async function hasEventAttendeesColumn(): Promise<boolean> {
  if (!eventsAttendeesPromise) {
    eventsAttendeesPromise = hasColumn("events", "attendees").catch(() => false);
  }
  return eventsAttendeesPromise;
}

/**
 * Adds or removes one attendee id and returns the resulting list.
 *
 * In auth mode this calls the `set_event_attendance()` RPC: 0003 makes
 * `events` operator-write-only, so a teacher's RSVP has to run inside the
 * SECURITY DEFINER function (which also removes the read-modify-write race).
 *
 * The legacy cookie mode has no database identity, so it keeps the old
 * read-modify-write on the `attendees` uuid[] column. Two people joining in the
 * same instant can race there; that path disappears with the legacy login.
 *
 * Idempotent in both modes: joining twice does not duplicate the id, and
 * leaving an event you never joined is a no-op rather than an error.
 */
export async function setEventAttendance(
  eventId: string,
  personId: string,
  joined: boolean,
): Promise<string[]> {
  if (!(await hasEventsTable())) throw new Error(EVENTS_MISSING);
  if (!(await hasEventAttendeesColumn())) throw new Error(EVENTS_ATTENDEES_MISSING);

  if (isAuthMode) {
    const { data, error } = await withTimeout(
      supabase.rpc("set_event_attendance", {
        p_event_id: eventId,
        p_joined: joined,
      }),
    );
    if (error) throw new Error(error.message);
    return toStringArray(data as string[] | null);
  }

  if (!personId) throw new Error("No person is signed in.");

  const { data, error } = await withTimeout(
    supabase.from("events").select("attendees").eq("id", eventId).single(),
  );
  if (error) throw new Error(error.message);

  const current = toStringArray((data as { attendees?: string[] | null }).attendees);
  const next = joined
    ? current.includes(personId)
      ? current
      : [...current, personId]
    : current.filter((id) => id !== personId);
  if (next.length === current.length) return current;

  const { error: writeError } = await withTimeout(
    supabase.from("events").update({ attendees: next }).eq("id", eventId),
  );
  if (writeError) throw new Error(writeError.message);
  return next;
}

/**
 * Uploads an event cover image to the 'event-covers' bucket and returns its
 * public URL. The file must be a JPEG - the form downscales to one first.
 */export async function uploadEventCover(image: Blob): Promise<string> {
  const filePath = `event-cover/${crypto.randomUUID()}.jpg`;
  return uploadToCourseBucket(
    EVENT_COVERS_BUCKET,
    filePath,
    image,
    "image/jpeg",
    "Cover image",
  );
}

/**
 * Uploads the center logo to the 'Logo' bucket and returns its public URL, which
 * the Settings page stores in `center_settings.logo_url`.
 *
 * Each upload gets a fresh UUID path and `upsert: false`, so replacing the logo
 * never overwrites the object the previous settings rows point at. Orphaned
 * objects are left in the bucket rather than deleted: there is no Supabase Auth
 * here, so a delete policy is not granted, and a stale logo file is harmless.
 * Rows saved before the 'Logo' bucket keep working through the absolute URL
 * they already store (the legacy 'university-logo' bucket stays readable).
 *
 * The blob must be a PNG - logos rely on transparency, which a JPEG re-encode
 * would flatten onto an opaque background.
 */
export async function uploadUniversityLogo(logo: Blob): Promise<string> {
  const filePath = `logo/${crypto.randomUUID()}.png`;
  return uploadToCourseBucket(
    CENTER_LOGO_BUCKET,
    filePath,
    logo,
    "image/png",
    "University logo",
  );
}

// --------------------------------------------------------------- planning

interface PlanningRow {
  id: string;
  teacher_id: string;
  /**
   * Optional hydrated teacher name. No migration ships it, but a database with
   * a denormalized `teacher_name` / `instructor_name` / `professor_name`
   * column must still surface it (`rows()` selects *).
   */
  teacher_name?: string | null;
  instructor_name?: string | null;
  professor_name?: string | null;
  date: string;
  course: string | null;
  topic: string | null;
  session_type?: string | null;
  class_name?: string | null;
  session_time?: string | null;
  room_name?: string | null;
  program_id?: string | null;
  training_id?: string | null;
  notes?: string | null;
  branch_id?: string | null;
  /** PFE/STAGE/Soutenance jury panel; absent on every other session kind. */
  jury_teacher_ids?: string[] | null;
  /** Daily lesson material attached by the teacher (Course & Materials). */
  material_url?: string | null;
  material_name?: string | null;
  /** Microsoft Teams join link of an online session. */
  meeting_url?: string | null;
  /** Free-text exam kind typed in the entry form's "Other / Text" option. */
  custom_session_type?: string | null;
}

function planningFromRow(row: PlanningRow): PlanningRecord {
  return {
    id: row.id,
    teacherId: row.teacher_id,
    teacherName:
      row.teacher_name?.trim() ||
      row.instructor_name?.trim() ||
      row.professor_name?.trim() ||
      undefined,
    date: row.date,
    course: row.course ?? undefined,
    sessionType: isPlanningSessionType(row.session_type)
      ? row.session_type
      : "In-class",
    className: row.class_name ?? undefined,
    sessionTime: row.session_time ?? undefined,
    roomName: row.room_name ?? undefined,
    programId: row.program_id ?? undefined,
    trainingId: row.training_id ?? undefined,
    branchId: row.branch_id ?? undefined,
    content: row.topic ?? "",
    notes: row.notes ?? undefined,
    juryTeacherIds:
      row.jury_teacher_ids && row.jury_teacher_ids.length > 0
        ? row.jury_teacher_ids
        : undefined,
    materialUrl: row.material_url ?? undefined,
    materialName: row.material_name ?? undefined,
    meetingUrl: row.meeting_url ?? undefined,
    customSessionType: row.custom_session_type ?? undefined,
  };
}

export async function listPlanning(): Promise<PlanningRecord[]> {
  return (await rows<PlanningRow>("planning")).map(planningFromRow);
}

/**
 * The teacher a class module is assigned to in `branch_materials`, used as the
 * last resort for a planning row that has no teacher id. The branch is matched
 * by FK, then by its mirrored training, then by the class label both portals
 * display; the material must name the session's course. Only an answer every
 * candidate agrees on is returned, so an ambiguous module never shows the
 * wrong teacher.
 */
function materialTeacherForEntry(
  entry: PlanningRecord,
  branches: BranchRecord[],
  materials: BranchMaterialRecord[],
): string {
  const course = entry.course?.trim() ?? "";
  if (!course) return "";
  const label = entry.className?.trim() ?? "";
  const labelKey = normalizeCourseName(label);
  const branch =
    (entry.branchId
      ? branches.find((candidate) => candidate.id === entry.branchId)
      : undefined) ??
    (entry.trainingId
      ? branches.find(
          (candidate) => candidate.trainingId === entry.trainingId,
        )
      : undefined) ??
    (labelKey
      ? branches.find(
          (candidate) =>
            classLabelsMatch(normalizeCourseName(candidate.name), labelKey) ||
            subjectNamesMatch(candidate.name, label),
        )
      : undefined);
  const candidates = (branch
    ? materials.filter((material) => material.branchId === branch.id)
    : materials
  ).filter((material) => subjectNamesMatch(material.name, course));
  const names = new Set(
    candidates.map((material) => material.teacherName.trim()).filter(Boolean),
  );
  return names.size === 1 ? [...names][0] : "";
}

/**
 * Display name of the teacher leading each planning row, keyed by planning row
 * id. Rows that cannot be resolved are left out of the map, so callers render
 * their own "Not assigned" label instead of a blank or a raw id.
 *
 * Legacy planning rows are not reliable in one direction only: some carry a
 * hydrated name, most carry just `teacher_id`, and a few have neither because
 * an older build wrote them without one. So the lookup degrades in that order —
 * hydrated name, the `teachers` row behind `teacher_id`, then the teacher the
 * class module is assigned to in `branch_materials`.
 *
 * The branches tables are optional schema: when they are missing the lookup
 * simply stops after `teachers` and the row shows "Not assigned".
 */
export async function resolvePlanningTeacherNames(
  entries: PlanningRecord[],
): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (entries.length === 0) return names;

  const teachers = await listTeachers().catch(() => [] as Teacher[]);
  const teachersById = new Map(
    teachers.map((teacher) => [teacher.id, teacher.fullName]),
  );

  const needsMaterials = entries.some((entry) => {
    const hasName = Boolean(entry.teacherName?.trim());
    return !hasName && !teachersById.get(entry.teacherId ?? "");
  });
  let branches: BranchRecord[] = [];
  let materials: BranchMaterialRecord[] = [];
  if (needsMaterials) {
    [branches, materials] = await Promise.all([
      listBranches().catch(() => [] as BranchRecord[]),
      listBranchMaterials().catch(() => [] as BranchMaterialRecord[]),
    ]);
  }

  for (const entry of entries) {
    const name =
      entry.teacherName?.trim() ||
      teachersById.get(entry.teacherId ?? "") ||
      materialTeacherForEntry(entry, branches, materials);
    if (name) names.set(entry.id, name);
  }
  return names;
}

/**
 * "BTS · Réseaux et sécurité informatique" — the class label the teacher
 * Planning form stores in `planning.class_name`. Shared by both portals so the
 * teacher's write and the student's filter cannot drift apart.
 */
export function classNameFor(program: string, training: string): string {
  return [program, training]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" · ");
}

// `program_id`/`training_id` were added after the table shipped (and after
// class_name), so probe once: reading is safe because `rows` selects *, but a
// filter on a column that does not exist makes PostgREST reject the whole
// query. Writes omit the fields instead of failing, so a teacher can keep
// logging sessions on a database that has not run the migration yet.
let planningScopeColumnsPromise: Promise<boolean> | null = null;

function hasPlanningScopeColumns(): Promise<boolean> {
  if (!planningScopeColumnsPromise) {
    planningScopeColumnsPromise = (async () => {
      const [programId, trainingId] = await Promise.all([
        hasColumn("planning", "program_id"),
        hasColumn("planning", "training_id"),
      ]);
      return programId && trainingId;
    })();
  }
  return planningScopeColumnsPromise;
}

/**
 * Words that carry no class identity: connectors and articles. They may be
 * dropped or reordered between two labels for the same class ("Réseaux &
 * Sécurité" vs "Réseaux et sécurité").
 */
const CLASS_LABEL_CONNECTORS = new Set([
  "et",
  "and",
  "de",
  "du",
  "des",
  "of",
  "la",
  "le",
  "les",
  "the",
  "d",
  "l",
]);

/**
 * Significant words of an already-normalized class label. Single-character
 * leftovers ("1", "a") carry no class information, so they are dropped: they
 * only add noise when two labels are compared word by word.
 */
function classLabelTokens(label: string): string[] {
  return label.split(" ").filter((token) => token.length > 1);
}

/**
 * Word-for-word comparison for labels that contain the same class words in a
 * different order or without their connectors, e.g.
 * "BTS · Réseaux et sécurité informatique" vs "Réseaux & Sécurité Informatique".
 *
 * The extra words on one side may only be connectors, or that side's program
 * tier (its first word — `classNameFor()` writes the program first). Two
 * different tiers never match, and a different training that merely shares a
 * few words is rejected, so a Commerce student never sees the Networking
 * timetable just because both are "BTS".
 */
function classLabelsShareWords(rowLabel: string, wantedLabel: string): boolean {
  const rowTokens = classLabelTokens(rowLabel);
  const wantedTokens = classLabelTokens(wantedLabel);
  if (rowTokens.length === 0 || wantedTokens.length === 0) return false;

  const row = new Set(rowTokens);
  const wanted = new Set(wantedTokens);
  if (!rowTokens.some((token) => wanted.has(token))) return false;

  const rowExtras = rowTokens.filter((token) => !wanted.has(token));
  const wantedExtras = wantedTokens.filter((token) => !row.has(token));
  // A dropped tier is fine, two different tiers are not (CAP vs BTS).
  const rowDroppedTier = rowExtras.includes(rowTokens[0]);
  const wantedDroppedTier = wantedExtras.includes(wantedTokens[0]);
  if (rowDroppedTier && wantedDroppedTier) return false;

  const onlyTierOrConnector = (extras: string[], tier: string) =>
    extras.every(
      (token) => token === tier || CLASS_LABEL_CONNECTORS.has(token),
    );
  return (
    onlyTierOrConnector(rowExtras, rowTokens[0]) &&
    onlyTierOrConnector(wantedExtras, wantedTokens[0])
  );
}

/**
 * Does a planning row's class label name the student's class?
 *
 * Both labels are already normalized by `normalizeCourseName()` (case, accents,
 * apostrophes and every separator — " · ", "-", "&", "/" — collapse to single
 * spaces), so the remaining differences are the ones a hand-typed or legacy
 * label carries:
 *
 *   "BTS · Réseaux et sécurité informatique"  (student, from the DB joins)
 *   "Réseaux & Sécurité Informatique"         (legacy teacher course text)
 *   "BTS - Réseaux et sécurité informatique - G1"  (operator branch grid)
 *
 * Exact equality, containment in either direction, and word coverage all count
 * as the same class. Sharing only the program tier ("BTS") is NOT a match once
 * the student has a training, so a Commerce student never sees the Networking
 * timetable.
 */
function classLabelsMatch(rowLabel: string, wantedLabel: string): boolean {
  if (!rowLabel || !wantedLabel) return false;
  if (rowLabel === wantedLabel) return true;

  const [shorter, longer] =
    rowLabel.length <= wantedLabel.length
      ? [rowLabel, wantedLabel]
      : [wantedLabel, rowLabel];
  if (shorter.length >= 3 && longer.includes(shorter)) return true;

  return classLabelsShareWords(rowLabel, wantedLabel);
}

/**
 * The signed-in student's schedule. Rows are matched on the stable class scope
 * (`planning.training_id`, else `program_id`) or on the normalized
 * "CODE · Training" label in `planning.class_name`.
 *
 * There is no `class_id` column: a planning row is scoped by the training (and
 * program) it was taught to plus the label both portals display. The whole
 * table is fetched and filtered here instead of using an `.eq` on either
 * column: a server-side FK filter hides teacher entries that were saved before
 * the scope migration (NULL FKs, matching label), and a server-side label
 * filter is byte-exact, so a stray space, case or separator difference hid the
 * entry entirely. One malformed/legacy entry must never blank the student's
 * week.
 *
 * Matching order matters: a class label match wins over a conflicting FK.
 * IDs can be stale or unlinked (a session re-scoped in one grid keeps the old
 * `training_id`), and the label is what the student's card shows — so an entry
 * whose label names their class must never be dropped because of an old id.
 */
function planningBelongsToClass(
  entry: PlanningRecord,
  wantedLabel: string,
  programId?: string,
  trainingId?: string,
): boolean {
  // A stable training id (which implies its program) wins outright, even
  // after the program/training was renamed.
  if (trainingId && entry.trainingId === trainingId) return true;

  // The class label is the fallback for rows saved before the scope columns
  // existed, and the rescue path when the stored ids point elsewhere.
  const rowLabel = normalizeCourseName(entry.className);
  if (classLabelsMatch(rowLabel, wantedLabel)) return true;

  // No label evidence: a conflicting scope is a different class.
  if (programId && entry.programId && entry.programId !== programId) {
    return false;
  }
  if (trainingId && entry.trainingId && entry.trainingId !== trainingId) {
    return false;
  }

  // Partial scope only: a row scoped by program alone belongs to every class
  // of that program, which is the best a pre-training row can offer.
  return Boolean(
    programId &&
      entry.programId === programId &&
      !trainingId &&
      !entry.trainingId,
  );
}

export async function listPlanningForClass(
  className: string,
  scope?: { programId?: string; trainingId?: string },
): Promise<PlanningRecord[]> {
  const all = (
    await rows<PlanningRow>("planning", {
      order: { column: "date", ascending: true },
    })
  ).map(planningFromRow);
  const wantedLabel = normalizeCourseName(className);

  return all.filter((entry) =>
    planningBelongsToClass(
      entry,
      wantedLabel,
      scope?.programId,
      scope?.trainingId,
    ),
  );
}

export interface StudentCourseSubjects {
  /**
   * Subjects used to include course rows in the student's list: the class's own
   * course sessions plus shared modules scheduled for several classes of the
   * program.
   */
  planned: string[];
  /**
   * Every subject offered as a filter option: `planned` first, then the rest of
   * the program's course-type subjects. The dropdown must stay populated from
   * the curriculum even when no course/material has been uploaded for the
   * class yet.
   */
  options: string[];
}

/**
 * Course subjects (matières) for the student's Cours page, resolved from the
 * same `planning` rows the Planification page uses.
 *
 * `planned` is what the class actually follows: every course-type session
 * logged for the student's class, a subject scheduled for **at least two
 * classes of the same program**, or a program-wide subject with no class label
 * at all. Those are the shared/transverse modules (Arabe, Anglais, Droit, ...)
 * a teacher may have logged under only one specialization. The two-class rule
 * keeps another specialization's unique module out of the course list.
 *
 * `options` additionally lists every course subject in the program, so the
 * subject dropdown is populated even when this class has no course rows yet.
 */
export async function listScheduledCourseSubjects(
  className: string,
  scope: { program?: string; programId?: string; trainingId?: string },
): Promise<StudentCourseSubjects> {
  const all = (
    await rows<PlanningRow>("planning", {
      order: { column: "date", ascending: true },
    })
  ).map(planningFromRow);
  const wantedLabel = normalizeCourseName(className);
  const programCode = normalizeCourseName(scope.program);

  const subjectOf = (entry: PlanningRecord): string =>
    planningCategoryFor(entry.sessionType) === "course"
      ? (entry.course ?? "").trim()
      : "";

  // A row belongs to the program through its program FK, or — for legacy rows
  // without one — through the program code `classNameFor()` writes first.
  const belongsToProgram = (entry: PlanningRecord): boolean => {
    if (entry.programId) {
      return !scope.programId || entry.programId === scope.programId;
    }
    if (!programCode) return false;
    return normalizeCourseName(entry.className).split(" ").includes(programCode);
  };

  // A stable class key: the label without its program tier, so "BTS ·
  // Commerce" and "Commerce" count as one class. Labels are preferred over
  // the training FK because legacy rows carry a label but no id; mixing both
  // would count one class twice and turn its own module into a "shared" one.
  // A row with no class evidence but a program scope is program-wide (it is
  // taught to every class of the tier), not a class of its own.
  const PROGRAM_WIDE = "program";
  const classKeyOf = (entry: PlanningRecord): string => {
    const tokens = normalizeCourseName(entry.className).split(" ");
    if (programCode && tokens[0] === programCode) tokens.shift();
    const label = tokens.join(" ");
    if (label) return `label:${label}`;
    if (entry.trainingId) return `id:${entry.trainingId}`;
    return PROGRAM_WIDE;
  };

  // Normalized subject -> original label, so the dropdown shows the spelling
  // the planification actually uses.
  const own = new Map<string, string>();
  const program = new Map<
    string,
    { label: string; classes: Set<string>; programWide: boolean }
  >();

  for (const entry of all) {
    const name = subjectOf(entry);
    const key = normalizeCourseName(name);
    if (!key) continue;
    const isOwn = planningBelongsToClass(
      entry,
      wantedLabel,
      scope.programId,
      scope.trainingId,
    );
    const isProgram = belongsToProgram(entry);
    if (isOwn && !own.has(key)) own.set(key, name);
    if (!isProgram) continue;
    const group = program.get(key) ?? {
      label: name,
      classes: new Set<string>(),
      programWide: false,
    };
    const classKey = classKeyOf(entry);
    group.classes.add(classKey);
    if (classKey === PROGRAM_WIDE) group.programWide = true;
    program.set(key, group);
  }

  // Planned: own subjects plus modules shared by two or more classes, or
  // taught to the whole program (no class scope at all).
  const planned = new Map(own);
  for (const [key, group] of program) {
    if ((group.programWide || group.classes.size >= 2) && !planned.has(key)) {
      planned.set(key, group.label);
    }
  }

  // Options: the planned ones, then every other course subject in the program.
  const options = new Map(planned);
  for (const [key, group] of program) {
    if (!options.has(key)) options.set(key, group.label);
  }

  return { planned: [...planned.values()], options: [...options.values()] };
}

const PLANNING_SESSION_TYPE_MISSING =
  "The planning session type field is not set up yet. Run supabase/planning-session-type-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningSessionTypeColumnPromise: Promise<boolean> | null = null;

function hasPlanningSessionTypeColumn(): Promise<boolean> {
  if (!planningSessionTypeColumnPromise) {
    planningSessionTypeColumnPromise = hasColumn("planning", "session_type");
  }
  return planningSessionTypeColumnPromise;
}

// `class_name` and `session_time` were added after the table shipped. Reading
// is safe (`rows` uses select *), but PostgREST rejects an unknown column in a
// write, so probe once and fail with a migration hint instead of a raw schema
// error. Both columns are added together by the same migration.
const PLANNING_CLASS_TIME_MISSING =
  "The planning class and time fields are not set up yet. Run supabase/planning-class-time-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningClassTimeColumnsPromise: Promise<boolean> | null = null;

function hasPlanningClassTimeColumns(): Promise<boolean> {
  if (!planningClassTimeColumnsPromise) {
    planningClassTimeColumnsPromise = (async () => {
      const [className, sessionTime] = await Promise.all([
        hasColumn("planning", "class_name"),
        hasColumn("planning", "session_time"),
      ]);
      return className && sessionTime;
    })();
  }
  return planningClassTimeColumnsPromise;
}

// `room_name` was added for the operator Planification grid. Same rule as
// class/time: read is safe, a write has to be skipped until the migration runs.
const PLANNING_ROOM_MISSING =
  "The planning room field is not set up yet. Run supabase/planning-room-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningRoomColumnPromise: Promise<boolean> | null = null;

function hasPlanningRoomColumn(): Promise<boolean> {
  if (!planningRoomColumnPromise) {
    planningRoomColumnPromise = hasColumn("planning", "room_name");
  }
  return planningRoomColumnPromise;
}

// `notes` is the operator's internal comment on a session (the shared entry form
// exposes it). Same rule as room_name: omitted from writes until the migration
// has run, with an actionable error when a note would otherwise be lost.
const PLANNING_NOTES_MISSING =
  "The planning notes field is not set up yet. Run supabase/planning-notes-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningNotesColumnPromise: Promise<boolean> | null = null;

function hasPlanningNotesColumn(): Promise<boolean> {
  if (!planningNotesColumnPromise) {
    planningNotesColumnPromise = hasColumn("planning", "notes");
  }
  return planningNotesColumnPromise;
}

// `jury_teacher_ids` is the Planning PFE panel (supervisor, president, examiner).
// Same rule as notes: a database without the migration keeps saving ordinary
// sessions, but a PFE save that carries a panel fails with the migration hint
// instead of silently dropping the jury.
const PLANNING_JURY_MISSING =
  "The planning jury field is not set up yet. Run supabase/planning-jury-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningJuryColumnPromise: Promise<boolean> | null = null;

function hasPlanningJuryTeacherIdsColumn(): Promise<boolean> {
  if (!planningJuryColumnPromise) {
    planningJuryColumnPromise = hasColumn("planning", "jury_teacher_ids");
  }
  return planningJuryColumnPromise;
}

// `material_url`/`material_name` hold the optional daily lesson material of a
// Course & Materials entry. Same rule as notes: a database without the
// migration keeps saving sessions, but a save that attaches a material fails
// with the migration hint instead of silently dropping it.
const PLANNING_MATERIAL_MISSING =
  "Planning course materials are not set up yet. Run supabase/planning-material-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningMaterialColumnsPromise: Promise<boolean> | null = null;
let planningBranchIdColumnPromise: Promise<boolean> | null = null;

function hasPlanningBranchIdColumn(): Promise<boolean> {
  if (!planningBranchIdColumnPromise) {
    planningBranchIdColumnPromise = hasColumn("planning", "branch_id");
  }
  return planningBranchIdColumnPromise;
}

function hasPlanningMaterialColumns(): Promise<boolean> {
  if (!planningMaterialColumnsPromise) {
    planningMaterialColumnsPromise = (async () => {
      const [url, name] = await Promise.all([
        hasColumn("planning", "material_url"),
        hasColumn("planning", "material_name"),
      ]);
      return url && name;
    })();
  }
  return planningMaterialColumnsPromise;
}

// `meeting_url` is the Microsoft Teams join link of an online session. Same
// rule as the material: a database without the migration keeps saving ordinary
// sessions, but a save that carries a link fails with the hint instead of
// silently dropping it.
const PLANNING_MEETING_URL_MISSING =
  "Planning Teams links are not set up yet. Run supabase/planning-meeting-url-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningMeetingUrlColumnPromise: Promise<boolean> | null = null;

function hasPlanningMeetingUrlColumn(): Promise<boolean> {
  if (!planningMeetingUrlColumnPromise) {
    planningMeetingUrlColumnPromise = hasColumn("planning", "meeting_url");
  }
  return planningMeetingUrlColumnPromise;
}

// `custom_session_type` holds the exam kind a teacher typed instead of picking
// one of the fixed session types. Same rule as the other optional columns: a
// database without the migration keeps saving exams, but a save that carries a
// custom type fails with the hint instead of silently dropping it.
const PLANNING_CUSTOM_SESSION_TYPE_MISSING =
  "Custom exam types are not set up yet. Run supabase/planning-custom-session-type-migration.sql in the Supabase SQL Editor, reload the page, then try again.";

let planningCustomSessionTypeColumnPromise: Promise<boolean> | null = null;

function hasPlanningCustomSessionTypeColumn(): Promise<boolean> {
  if (!planningCustomSessionTypeColumnPromise) {
    planningCustomSessionTypeColumnPromise = hasColumn(
      "planning",
      "custom_session_type",
    );
  }
  return planningCustomSessionTypeColumnPromise;
}

export async function insertPlanning(record: PlanningRecord): Promise<void> {
  if (!(await hasPlanningSessionTypeColumn())) {
    throw new Error(PLANNING_SESSION_TYPE_MISSING);
  }
  const supportsClassTime = await hasPlanningClassTimeColumns();
  if (
    !supportsClassTime &&
    (record.className !== undefined || record.sessionTime !== undefined)
  ) {
    throw new Error(PLANNING_CLASS_TIME_MISSING);
  }
  const supportsScope = await hasPlanningScopeColumns();
  const supportsBranch = await hasPlanningBranchIdColumn();
  const supportsRoom = await hasPlanningRoomColumn();
  if (!supportsRoom && record.roomName !== undefined) {
    throw new Error(PLANNING_ROOM_MISSING);
  }
  const supportsNotes = await hasPlanningNotesColumn();
  if (!supportsNotes && record.notes !== undefined) {
    throw new Error(PLANNING_NOTES_MISSING);
  }
  const supportsJury = await hasPlanningJuryTeacherIdsColumn();
  if (!supportsJury && (record.juryTeacherIds?.length ?? 0) > 0) {
    throw new Error(PLANNING_JURY_MISSING);
  }
  // A carried material needs the columns; an empty value only clears an
  // existing one, so it is dropped silently on a database without them.
  const supportsMaterial = await hasPlanningMaterialColumns();
  if (!supportsMaterial && record.materialUrl) {
    throw new Error(PLANNING_MATERIAL_MISSING);
  }
  // An empty value is only a no-op on insert, so it is dropped silently on a
  // database without the column; a carried link must not be lost.
  const supportsMeetingUrl = await hasPlanningMeetingUrlColumn();
  if (!supportsMeetingUrl && record.meetingUrl) {
    throw new Error(PLANNING_MEETING_URL_MISSING);
  }
  const supportsCustomType = await hasPlanningCustomSessionTypeColumn();
  if (!supportsCustomType && record.customSessionType) {
    throw new Error(PLANNING_CUSTOM_SESSION_TYPE_MISSING);
  }

  const { error } = await withTimeout(
    supabase.from("planning").insert({
      id: record.id,
      teacher_id: record.teacherId,
      date: record.date,
      course: record.course ?? null,
      session_type: record.sessionType,
      topic: record.content,
      // Omitted on databases that have not run the migration yet, so entries
      // without class/time keep saving there.
      ...(supportsClassTime
        ? {
            class_name: record.className ?? null,
            session_time: record.sessionTime ?? null,
          }
        : {}),
      // Dropped (not rejected) before the scope migration: the student query
      // then falls back to class_name.
      ...(supportsScope
        ? {
            program_id: record.programId ?? null,
            training_id: record.trainingId ?? null,
          }
        : {}),
      ...(supportsBranch && record.branchId ? { branch_id: record.branchId } : {}),
      ...(supportsRoom ? { room_name: record.roomName ?? null } : {}),
      ...(supportsNotes ? { notes: record.notes ?? null } : {}),
      ...(supportsJury
        ? { jury_teacher_ids: record.juryTeacherIds ?? null }
        : {}),
      ...(supportsMaterial && record.materialUrl !== undefined
        ? {
            material_url: record.materialUrl || null,
            material_name: record.materialName || null,
          }
        : {}),
      ...(supportsMeetingUrl
        ? { meeting_url: record.meetingUrl || null }
        : {}),
      ...(supportsCustomType
        ? { custom_session_type: record.customSessionType || null }
        : {}),
    }),
  );
  if (error) throw new Error(error.message);
}

export async function updatePlanning(
  id: string,
  values: Pick<
    PlanningRecord,
    | "course"
    | "sessionType"
    | "className"
    | "sessionTime"
    | "roomName"
    | "programId"
    | "trainingId"
    | "branchId"
    | "content"
    | "notes"
    | "juryTeacherIds"
    | "materialUrl"
    | "materialName"
    | "meetingUrl"
    | "customSessionType"
  > & {
    /** Operator editor only: reassign the session to another teacher. */
    teacherId?: string;
    /** Operator branch timetable: move the session to another day. */
    date?: string;
  },
): Promise<void> {
  if (!(await hasPlanningSessionTypeColumn())) {
    throw new Error(PLANNING_SESSION_TYPE_MISSING);
  }
  const supportsClassTime = await hasPlanningClassTimeColumns();
  if (
    !supportsClassTime &&
    (values.className !== undefined || values.sessionTime !== undefined)
  ) {
    throw new Error(PLANNING_CLASS_TIME_MISSING);
  }
  const supportsScope = await hasPlanningScopeColumns();
  const supportsBranch = await hasPlanningBranchIdColumn();
  const supportsRoom = await hasPlanningRoomColumn();
  if (!supportsRoom && values.roomName !== undefined) {
    throw new Error(PLANNING_ROOM_MISSING);
  }
  const supportsNotes = await hasPlanningNotesColumn();
  if (!supportsNotes && values.notes !== undefined) {
    throw new Error(PLANNING_NOTES_MISSING);
  }
  const supportsJury = await hasPlanningJuryTeacherIdsColumn();
  if (!supportsJury && values.juryTeacherIds !== undefined) {
    throw new Error(PLANNING_JURY_MISSING);
  }
  const supportsMaterial = await hasPlanningMaterialColumns();
  if (!supportsMaterial && values.materialUrl) {
    throw new Error(PLANNING_MATERIAL_MISSING);
  }
  const supportsMeetingUrl = await hasPlanningMeetingUrlColumn();
  if (!supportsMeetingUrl && values.meetingUrl) {
    throw new Error(PLANNING_MEETING_URL_MISSING);
  }
  const supportsCustomType = await hasPlanningCustomSessionTypeColumn();
  if (!supportsCustomType && values.customSessionType) {
    throw new Error(PLANNING_CUSTOM_SESSION_TYPE_MISSING);
  }

  const { error } = await withTimeout(
    supabase
      .from("planning")
      .update({
        course: values.course ?? null,
        session_type: values.sessionType,
        topic: values.content,
        // Null when a field was cleared, so editing can remove a class/time.
        ...(supportsClassTime
          ? {
              class_name: values.className ?? null,
              session_time: values.sessionTime ?? null,
            }
          : {}),
        // Null when the class is cleared, so a stale scope never outlives it.
        ...(supportsScope
          ? {
              program_id: values.programId ?? null,
              training_id: values.trainingId ?? null,
            }
          : {}),
        ...(supportsBranch
          ? { branch_id: values.branchId ?? null }
          : {}),
        ...(supportsRoom ? { room_name: values.roomName ?? null } : {}),
        // Only written when the caller actually touches the note, so the inline
        // room dropdown (which echoes the other fields) cannot wipe it.
        ...(supportsNotes && values.notes !== undefined
          ? { notes: values.notes || null }
          : {}),
        // Only written when the caller touches the jury, so an edit from the
        // shared session form (which has no jury field) cannot clear a panel.
        ...(supportsJury && values.juryTeacherIds !== undefined
          ? { jury_teacher_ids: values.juryTeacherIds }
          : {}),
        // Only written when the caller touches the material, so an edit from a
        // form without the attachment field cannot clear it.
        ...(supportsMaterial && values.materialUrl !== undefined
          ? {
              material_url: values.materialUrl || null,
              material_name: values.materialName || null,
            }
          : {}),
        // Always written when the caller sends it, so switching a session back
        // to In-class really clears the link (empty → null). Callers that do
        // not touch the field (exam/PFE dialogs) leave a stored link alone.
        ...(supportsMeetingUrl && values.meetingUrl !== undefined
          ? { meeting_url: values.meetingUrl || null }
          : {}),
        // Always written by the entry form, so picking a fixed exam kind again
        // clears the custom text instead of leaving it on the row.
        ...(supportsCustomType && values.customSessionType !== undefined
          ? { custom_session_type: values.customSessionType || null }
          : {}),
        // Only written when the caller moves the session, so a normal edit
        // never shifts its day.
        ...(values.date ? { date: values.date.slice(0, 10) } : {}),
        // Only written on a real reassignment, so the teacher portal's edits
        // can never move their own sessions.
        ...(values.teacherId ? { teacher_id: values.teacherId } : {}),
      })
      .eq("id", id),
  );
  if (error) throw new Error(error.message);
}

export async function deletePlanning(id: string): Promise<void> {
  const { error } = await withTimeout(
    supabase.from("planning").delete().eq("id", id),
  );
  if (error) throw new Error(error.message);
}

// --------------------------------------------------------------- dashboard

export interface DashboardStats {
  studentCount: number;
  teacherCount: number;
  attendanceRate: number;
  monthlyRevenue: number;
  totalPaid: number;
  pendingAmount: number;
  revenueByMonth: { month: string; amount: number }[];
  revenueByPlan: { name: string; value: number }[];
  studentsByProgram: { program: string; count: number }[];
}

/**
 * Aggregates the KPI cards and charts for the operator Dashboard from the
 * live tables. All filtering (incl. trash exclusion) is inherited from the
 * list helpers.
 */
export async function getDashboardStats(): Promise<DashboardStats> {
  const [students, teachers, attendance, payments] = await Promise.all([
    listStudents(),
    listTeachers(),
    loadAttendanceRecords(),
    listPayments(),
  ]);

  const now = new Date();
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const recentAttendance = attendance.filter((a) => {
    const d = new Date(a.date);
    return !Number.isNaN(d.getTime()) && d >= thirtyDaysAgo && d <= now;
  });
  const people = students.length + teachers.length;
  const attendanceRate =
    people > 0 ? Math.min(100, (recentAttendance.length / (30 * people)) * 100) : 0;

  const paid = payments.filter((p) => p.status === "paid");
  const sumPaid = (list: typeof paid) =>
    list.reduce((sum, p) => sum + Number(p.amount), 0);
  const totalPaid = Math.round(sumPaid(paid) * 100) / 100;

  const thisMonthKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const monthlyRevenue =
    Math.round(
      sumPaid(paid.filter((p) => p.paymentDate.startsWith(thisMonthKey))) * 100,
    ) / 100;

  const pendingAmount =
    Math.round(
      payments
        .filter((p) => p.status === "pending")
        .reduce((sum, p) => sum + Number(p.amount), 0) * 100,
    ) / 100;

  const revenueByMonth: { month: string; amount: number }[] = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    revenueByMonth.push({
      month: d.toLocaleString(undefined, { month: "short" }),
      amount:
        Math.round(sumPaid(paid.filter((p) => p.paymentDate.startsWith(key))) * 100) /
        100,
    });
  }

  const planTotals: Record<string, number> = {};
  for (const p of paid) {
    planTotals[p.planType] = (planTotals[p.planType] ?? 0) + Number(p.amount);
  }
  const revenueByPlan = Object.entries(planTotals).map(([plan, value]) => ({
    name: PLAN_LABELS[plan as Payment["planType"]] ?? (plan || "Unknown"),
    value: Math.round(value * 100) / 100,
  }));

  const programCounts: Record<string, number> = {};
  for (const s of students) {
    const key = s.program || "Unassigned";
    programCounts[key] = (programCounts[key] ?? 0) + 1;
  }
  const studentsByProgram = Object.entries(programCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([program, count]) => ({ program, count }));

  return {
    studentCount: students.length,
    teacherCount: teachers.length,
    attendanceRate,
    monthlyRevenue,
    totalPaid,
    pendingAmount,
    revenueByMonth,
    revenueByPlan,
    studentsByProgram,
  };
}

// ----------------------------------------------------------------- settings

export interface AppSettings {
  systemName?: string;
  universityName?: string;
  logoUrl?: string;
  language?: string;
  darkMode?: boolean;
  /** Academic year label, e.g. "2026-2027". */
  academicYear?: string;
  /** IANA zone, e.g. "Africa/Tunis". */
  timezone?: string;
  /** ISO 4217 currency code, e.g. "TND". */
  currency?: string;
  /** Idle timeout in minutes; 0 disables it. */
  sessionTimeoutMinutes?: number;
  /** The license key currently activated on this deployment. */
  licenseKey?: string;
  /** Plan label, e.g. "Standard". */
  licensePlan?: string;
  /** "active" | "expired" | "inactive", as stored on the row. */
  licenseStatus?: string;
  /** ISO timestamp the license expires at. */
  licenseExpiresAt?: string;
  /** ISO timestamp of the last full-database export. */
  lastBackupAt?: string;
}

type SettingsStore = Record<string, unknown>;

const SETTINGS_LOCAL_KEY = "ssm-settings";

/**
 * Settings live in the single-row `center_settings` table (id = 1). This cache
 * mirrors the legacy key shape so it can be read synchronously at bootstrap
 * (src/main.tsx) before Supabase responds, and so `theme.ts` / `i18n.ts` can
 * keep reading `dark_mode` / `language` from it. On a database that has not run
 * supabase/center-settings-migration.sql yet, reads fall back to the legacy
 * key/value `settings` rows (also cached here).
 */
function readLocalSettingsStore(): SettingsStore {
  try {
    const raw = localStorage.getItem(SETTINGS_LOCAL_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    return typeof parsed === "object" && parsed !== null
      ? (parsed as SettingsStore)
      : {};
  } catch {
    return {};
  }
}

function writeLocalSettingsStore(store: SettingsStore): void {
  try {
    localStorage.setItem(SETTINGS_LOCAL_KEY, JSON.stringify(store));
  } catch {
    // Quota/private-mode storage unavailable — the DB row is enough.
  }
}

function settingsFromStore(store: SettingsStore): AppSettings {
  return {
    systemName:
      typeof store.system_name === "string"
        ? (store.system_name as string)
        : undefined,
    universityName:
      typeof store.university_name === "string"
        ? (store.university_name as string)
        : undefined,
    logoUrl:
      typeof store.logo_url === "string" ? (store.logo_url as string) : undefined,
    language:
      typeof store.language === "string" ? (store.language as string) : undefined,
    darkMode: typeof store.dark_mode === "boolean" ? store.dark_mode : undefined,
    academicYear: textOrUndefined(store.academic_year),
    timezone: textOrUndefined(store.timezone),
    currency: textOrUndefined(store.currency),
    sessionTimeoutMinutes:
      typeof store.session_timeout_minutes === "number"
        ? store.session_timeout_minutes
        : undefined,
    licenseKey: textOrUndefined(store.license_key),
    licensePlan: textOrUndefined(store.license_plan),
    licenseStatus: textOrUndefined(store.license_status),
    licenseExpiresAt: textOrUndefined(store.license_expires_at),
    lastBackupAt: textOrUndefined(store.last_backup_at),
  };
}

/** Non-blank string or undefined, so blank columns read as "not set". */
function textOrUndefined(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

/**
 * The single `center_settings` row as PostgREST returns it. Every business
 * column is nullable, so a fresh row still maps cleanly onto AppSettings.
 */
interface CenterSettingsRow {
  id: number;
  system_name: string | null;
  university_name: string | null;
  logo_url: string | null;
  language: string | null;
  dark_mode: boolean | null;
  academic_year: string | null;
  timezone: string | null;
  currency: string | null;
  session_timeout_minutes: number | null;
  license_key: string | null;
  license_plan: string | null;
  license_status: string | null;
  license_expires_at: string | null;
  last_backup_at: string | null;
  updated_at?: string;
}

/** The row id every read and write targets; the table CHECK pins it to 1. */
const CENTER_SETTINGS_ID = 1;
const CENTER_SETTINGS_MIGRATION = "supabase/center-settings-migration.sql";

function settingsFromCenterRow(row: Partial<CenterSettingsRow>): AppSettings {
  return {
    systemName: textOrUndefined(row.system_name),
    universityName: textOrUndefined(row.university_name),
    logoUrl: textOrUndefined(row.logo_url),
    language: textOrUndefined(row.language),
    darkMode: typeof row.dark_mode === "boolean" ? row.dark_mode : undefined,
    academicYear: textOrUndefined(row.academic_year),
    timezone: textOrUndefined(row.timezone),
    currency: textOrUndefined(row.currency),
    sessionTimeoutMinutes:
      typeof row.session_timeout_minutes === "number"
        ? row.session_timeout_minutes
        : undefined,
    licenseKey: textOrUndefined(row.license_key),
    licensePlan: textOrUndefined(row.license_plan),
    licenseStatus: textOrUndefined(row.license_status),
    licenseExpiresAt: textOrUndefined(row.license_expires_at),
    lastBackupAt: textOrUndefined(row.last_backup_at),
  };
}

/** AppSettings -> the localStorage cache shape (legacy snake_case keys). */
function settingsToStore(settings: AppSettings): SettingsStore {
  return {
    system_name: settings.systemName ?? null,
    university_name: settings.universityName ?? null,
    logo_url: settings.logoUrl ?? null,
    language: settings.language ?? null,
    dark_mode: settings.darkMode ?? null,
    academic_year: settings.academicYear ?? null,
    timezone: settings.timezone ?? null,
    currency: settings.currency ?? null,
    session_timeout_minutes: settings.sessionTimeoutMinutes ?? null,
    license_key: settings.licenseKey ?? null,
    license_plan: settings.licensePlan ?? null,
    license_status: settings.licenseStatus ?? null,
    license_expires_at: settings.licenseExpiresAt ?? null,
    last_backup_at: settings.lastBackupAt ?? null,
  };
}

/** AppSettings -> the writable `center_settings` row (id = 1). */
function centerRowFromSettings(settings: AppSettings): Record<string, unknown> {
  return {
    id: CENTER_SETTINGS_ID,
    system_name: settings.systemName?.trim() || null,
    university_name: settings.universityName?.trim() || null,
    logo_url: settings.logoUrl ?? null,
    language: settings.language === "fr" ? "fr" : "en",
    dark_mode: settings.darkMode === true,
    academic_year: settings.academicYear?.trim() || null,
    timezone: settings.timezone?.trim() || null,
    currency: settings.currency?.trim() || null,
    session_timeout_minutes:
      typeof settings.sessionTimeoutMinutes === "number" &&
      Number.isFinite(settings.sessionTimeoutMinutes)
        ? Math.max(0, Math.round(settings.sessionTimeoutMinutes))
        : null,
    // The four license columns are deliberately NOT written here: they are owned
    // by the `activate_license_key()` RPC (and revoked for the client key), so a
    // Settings > Save can never re-stamp an expiry from a browser-computed value.
    last_backup_at: settings.lastBackupAt ?? null,
  };
}

/**
 * `center_settings` is optional schema: PostgREST answers a missing table (or a
 * dropped column) with a schema-cache error, which is turned into an actionable
 * "run the migration" message. Postgres validation errors pass through as-is.
 */
function centerSettingsError(error: {
  message: string;
  code?: string;
}): Error {
  const missing = /does not exist|schema cache|PGRST20[45]|42P01|42703/i.test(
    `${error.code ?? ""} ${error.message}`,
  );
  return new Error(
    missing ? `${error.message} Run ${CENTER_SETTINGS_MIGRATION}.` : error.message,
  );
}

/** Synchronous localStorage-only lookup; used at bootstrap by main.tsx. */
export function getCachedSettings(): AppSettings {
  return settingsFromStore(readLocalSettingsStore());
}

/** Applies (or clears) the app-wide `.dark` class on <html>. */
export function applyDarkMode(enabled: boolean): void {
  setTheme(enabled ? "dark" : "light");
}

/** Session key → value snapshot for the current settings (DB with local fallback). */
async function loadSettingsStore(): Promise<SettingsStore> {
  const { data, error } = await withTimeout(
    supabase.from("settings").select("key, value"),
  );
  if (error) return readLocalSettingsStore();
  const store: SettingsStore = {};
  for (const row of data ?? []) store[row.key as string] = row.value;
  return store;
}

/**
 * Reads the app-wide settings row (id = 1). The row is the single source of
 * truth for branding, language, theme, deployment parameters and the license;
 * `src/main.tsx` calls this before the first render so the login card already
 * shows the saved name and logo. Databases without the table degrade to the
 * legacy key/value rows, then to the localStorage cache.
 */
export async function getSettings(): Promise<AppSettings> {
  const { data, error } = await withTimeout(
    supabase
      .from("center_settings")
      .select("*")
      .eq("id", CENTER_SETTINGS_ID)
      .maybeSingle(),
  );
  if (!error && data) {
    const settings = settingsFromCenterRow(data as CenterSettingsRow);
    // Mirror into the boot cache so the next paint is instant and offline-safe.
    writeLocalSettingsStore(settingsToStore(settings));
    return settings;
  }
  // Row 1 is missing but the table exists: the cache is the best answer left.
  if (!error) return getCachedSettings();
  return settingsFromStore(await loadSettingsStore());
}

/**
 * Persists every setting as one `upsert` on `center_settings` row id = 1 and
 * stamps `updated_at`. The localStorage cache is written first so branding and
 * dark mode survive a reload even when the DB write is rejected (the caller then
 * gets an actionable error naming the migration file).
 */
export async function saveSettings(settings: AppSettings): Promise<void> {
  writeLocalSettingsStore(settingsToStore(settings));
  const { error } = await withTimeout(
    supabase.from("center_settings").upsert(
      {
        ...centerRowFromSettings(settings),
        updated_at: new Date().toISOString(),
      },
      { onConflict: "id" },
    ),
  );
  if (error) throw centerSettingsError(error);
}

/** The four license columns as stored by the database function. */
export interface StoredLicenseActivation {
  licenseKey: string;
  /** Plan label: "1 Month" | "3 Months" | "1 Year". */
  licensePlan: string;
  /** Always "Active" for a freshly activated key. */
  licenseStatus: string;
  /** ISO timestamp computed by the database from the key's prefix. */
  licenseExpiresAt: string;
}

/** Named in the error a database without the function receives. */
const LICENSE_ACTIVATION_MIGRATION = "supabase/license-activation-migration.sql";

/**
 * Activates a key through `public.activate_license_key()`.
 *
 * The expiration used to be computed in the browser and written with a plain
 * `center_settings` upsert, so anyone holding the publishable key could PATCH
 * `license_expires_at` to any date they liked. The database function now owns
 * the whole write: it validates the key shape, derives the term from the prefix
 * (`M-` 30 days, `3-` 90, `Y-` 365) and stamps the expiration itself. The same
 * migration revokes client UPDATE on the four license columns and DELETE on the
 * row, so the REST API can no longer set them directly.
 *
 * The localStorage cache is mirrored only after the write succeeds, so a
 * rejected key never looks active on the next boot.
 */
export async function saveLicenseActivation(
  rawKey: string,
): Promise<StoredLicenseActivation> {
  const { data, error } = await withTimeout(
    supabase.rpc("activate_license_key", { p_key: rawKey }),
  );

  if (error) {
    const message = `${error.code ?? ""} ${error.message}`;
    if (/invalid_license_key|22023/i.test(message)) {
      throw new Error(INVALID_LICENSE_KEY_MESSAGE);
    }
    if (
      /could not find the function|schema cache|PGRST20[25]|42(883|P01)/i.test(
        message,
      )
    ) {
      throw new Error(
        `License activation needs a database function that is not installed yet. Run ${LICENSE_ACTIVATION_MIGRATION} in the Supabase SQL Editor, then try the key again.`,
      );
    }
    throw centerSettingsError(error);
  }

  // `returns table (...)` answers with an array; tolerate a single object too.
  const row = (Array.isArray(data) ? data[0] : data) as
    | {
        license_key: string | null;
        license_plan: string | null;
        license_status: string | null;
        license_expires_at: string | null;
      }
    | null
    | undefined;

  if (!row?.license_key || !row.license_expires_at) {
    throw new Error(
      `License activation returned nothing. Run ${LICENSE_ACTIVATION_MIGRATION} in the Supabase SQL Editor, then try the key again.`,
    );
  }

  const stored: StoredLicenseActivation = {
    licenseKey: row.license_key,
    licensePlan: row.license_plan ?? "",
    licenseStatus: row.license_status ?? "",
    licenseExpiresAt: row.license_expires_at,
  };

  writeLocalSettingsStore({
    ...readLocalSettingsStore(),
    license_key: stored.licenseKey,
    license_plan: stored.licensePlan,
    license_status: stored.licenseStatus,
    license_expires_at: stored.licenseExpiresAt,
  });

  return stored;
}

/**
 * Stamps `last_backup_at` after a Backup & Export download. Best effort: a
 * failed stamp must never block the file the operator asked for, so the error is
 * swallowed and only the localStorage cache is updated.
 */
export async function markCenterBackupDone(
  at: string = new Date().toISOString(),
): Promise<void> {
  writeLocalSettingsStore({ ...readLocalSettingsStore(), last_backup_at: at });
  try {
    const { error } = await withTimeout(
      supabase
        .from("center_settings")
        .update({ last_backup_at: at, updated_at: at })
        .eq("id", CENTER_SETTINGS_ID),
    );
    if (error) return;
  } catch {
    // Optional schema / offline: the download itself already succeeded.
  }
}

/** Sidebar/top-bar branding; resilient to a missing settings table. */
export async function getSystemName(): Promise<string> {
  try {
    const settings = await getSettings();
    const name = settings.systemName?.trim();
    return name || "SSM";
  } catch {
    return "SSM";
  }
}

// ------------------------------------------------------------------- quizzes
// Teacher-authored multiple-choice quizzes (QCM). See the QCM block in
// supabase/schema.sql for the table shapes and why `questions` is jsonb.

/** One multiple-choice question. `id` is stable across edits so answers stay
 *  mapped to the right question even after a reorder. */
export interface QuizQuestion {
  id: string;
  text: string;
  /** Always four slots so the builder can label them A-D. */
  options: string[];
  /** Index into `options`. -1 means "not chosen yet". */
  correctIndex: number;
}

export interface Quiz {
  id: string;
  teacherId: string;
  title: string;
  description: string;
  /** Target course, or "" when the quiz is not tied to one. */
  courseId: string;
  questions: QuizQuestion[];
  isPublished: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface QuizResponse {
  id: string;
  quizId: string;
  studentId: string;
  /** Question id -> selected option index. */
  answers: Record<string, number>;
  score: number;
  createdAt: string;
}

interface QuizRow {
  id: string;
  teacher_id: string | null;
  title: string | null;
  description: string | null;
  course_id: string | null;
  questions: unknown;
  is_published: boolean | null;
  created_at: string | null;
  updated_at: string | null;
}

interface QuizResponseRow {
  id: string;
  quiz_id: string | null;
  student_id: string | null;
  answers: unknown;
  score: number | null;
  created_at: string | null;
}

/**
 * The columns the app reads and writes, asked for in one select so the probe
 * is a single round trip. Anything missing here is a schema that has drifted
 * from schema.sql, and the query returns 42703 naming the offender.
 */
const QUIZZ_COLUMNS =
  "id,teacher_id,title,description,course_id,questions,is_published,is_deleted,deleted_at,created_at,updated_at";
const QUIZ_RESPONSE_COLUMNS =
  "id,quiz_id,student_id,answers,score,created_at";

/**
 * PostgREST reports an unknown column as
 * `column <table>.<column> does not exist` (42703). Pull those names out so the
 * message can name exactly what to add instead of a generic failure.
 */
function missingColumnsFrom(error: { message: string } | null): string[] {
  const found: string[] = [];
  for (const match of (error?.message ?? "").matchAll(
    /column\s+\w+\.(\w+)\s+does not exist/gi,
  )) {
    if (!found.includes(match[1])) found.push(match[1]);
  }
  return found;
}

function quizzesMissingMessage(missing: string[]): string {
  if (missing.length === 0) {
    return 'The "quizzes" tables were not found. Run the QCM block in supabase/schema.sql (or supabase/qcm-migration.sql) in the Supabase SQL Editor.';
  }
  return `The QCM tables are missing column(s): ${missing.join(", ")}. Run supabase/qcm-migration.sql in the Supabase SQL Editor to add them.`;
}

let quizzesSchemaPromise: Promise<string[]> | null = null;

/**
 * Probed once, like hasEventsTable().
 *
 * Resolves to the list of missing columns, empty when the schema is complete.
 * A table can exist and still be unusable — a partial CREATE TABLE passes the
 * old "does quizzes exist" check and then fails every query with a raw 42703
 * — so the probe checks the columns the app actually depends on.
 */
async function missingQuizColumns(): Promise<string[]> {
  if (!quizzesSchemaPromise) {
    quizzesSchemaPromise = withTimeout(
      supabase.from("quizzes").select(QUIZZ_COLUMNS).limit(1),
      PROBE_TIMEOUT_MS,
    )
      .then(async ({ error }) => {
        // Table absent entirely, or a column is missing: name the columns.
        if (error) return missingColumnsFrom(error);
        // quizzes is fine; quiz_responses may still be behind.
        const responses = await withTimeout(
          supabase.from("quiz_responses").select(QUIZ_RESPONSE_COLUMNS).limit(1),
          PROBE_TIMEOUT_MS,
        );
        return missingColumnsFrom(responses.error);
      })
      .catch(() => []);
  }
  return quizzesSchemaPromise;
}

/** Throws an actionable message when the deployed QCM schema is behind. */
async function assertQuizzesReady(): Promise<void> {
  const missing = await missingQuizColumns();
  if (missing.length > 0) throw new Error(quizzesMissingMessage(missing));
}

/** Parses a JSON object, tolerating the double-encoded values PostgREST returns. */
function safeParseJsonRecord(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    if (typeof parsed === "string") return safeParseJsonRecord(parsed);
  } catch {
    return {};
  }
  return {};
}

/**
 * Normalises the stored `questions` jsonb into QuizQuestion[].
 *
 * PostgREST can hand a jsonb column back as a JSON *string* (this has already
 * happened to courses.materials in this schema), so the string case is parsed
 * rather than assumed away; calling .map() on it would throw
 * "questions.map is not a function". Entries that are not objects, or that
 * carry neither text nor options, are dropped, and every question is padded to
 * four options with a numeric correctIndex so the UI can index safely.
 */
export function toQuizQuestions(value: unknown): QuizQuestion[] {
  const raw: unknown[] = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? safeParseJsonArray(value)
      : [];
  const questions: QuizQuestion[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const text = typeof record.text === "string" ? record.text.trim() : "";
    const options = Array.isArray(record.options)
      ? record.options
          .filter((o): o is string => typeof o === "string")
          .map((o) => o.trim())
      : [];
    if (!text && !options.some(Boolean)) continue;
    while (options.length < 4) options.push("");
    const correctIndex = Number(record.correctIndex);
    questions.push({
      id:
        typeof record.id === "string" && record.id
          ? record.id
          : crypto.randomUUID(),
      text,
      options: options.slice(0, 4),
      correctIndex: Number.isInteger(correctIndex) ? correctIndex : -1,
    });
  }
  return questions;
}

function quizFromRow(row: QuizRow): Quiz {
  return {
    id: row.id,
    teacherId: row.teacher_id ?? "",
    title: row.title ?? "",
    description: row.description ?? "",
    courseId: row.course_id ?? "",
    questions: toQuizQuestions(row.questions),
    isPublished: row.is_published === true,
    createdAt: row.created_at ?? "",
    updatedAt: row.updated_at ?? "",
  };
}

function quizResponseFromRow(row: QuizResponseRow): QuizResponse {
  const raw = Array.isArray(row.answers)
    ? {}
    : typeof row.answers === "string"
      ? safeParseJsonRecord(row.answers)
      : ((row.answers as Record<string, unknown> | null) ?? {});
  const answers: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    const index = Number(value);
    if (Number.isInteger(index)) answers[key] = index;
  }
  return {
    id: row.id,
    quizId: row.quiz_id ?? "",
    studentId: row.student_id ?? "",
    answers,
    score: row.score ?? 0,
    createdAt: row.created_at ?? "",
  };
}

/** Every non-deleted quiz owned by one teacher, newest first. */
export async function listTeacherQuizzes(teacherId: string): Promise<Quiz[]> {
  await assertQuizzesReady();
  const { data, error } = await withTimeout(
    supabase
      .from("quizzes")
      .select("*")
      .eq("teacher_id", teacherId)
      .or("is_deleted.is.false,is_deleted.is.null")
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as QuizRow[]).map(quizFromRow);
}

/**
 * Creates a quiz, or updates the existing one when `id` is given. The teacher
 * id comes from the caller and updates are additionally filtered by it, so one
 * teacher cannot overwrite another's quiz.
 *
 * THROWS on failure — callers catch it and show the message inline, matching
 * saveTeacherCourse().
 */
export async function saveQuiz(
  values: Omit<Quiz, "id" | "createdAt" | "updatedAt">,
  id?: string,
): Promise<Quiz> {
  await assertQuizzesReady();
  const payload = {
    teacher_id: values.teacherId,
    title: values.title,
    description: values.description || null,
    course_id: values.courseId || null,
    questions: values.questions,
    is_published: values.isPublished,
    updated_at: new Date().toISOString(),
  };
  const query = id
    ? supabase
        .from("quizzes")
        .update(payload)
        .eq("id", id)
        .eq("teacher_id", values.teacherId)
        .select("*")
        .single()
    : supabase.from("quizzes").insert(payload).select("*").single();
  const { data, error } = await withTimeout(query);
  if (error) throw new Error(error.message);
  return quizFromRow(data as QuizRow);
}

/** Toggles a quiz between draft and published without touching its content. */
export async function setQuizPublished(
  quizId: string,
  teacherId: string,
  isPublished: boolean,
): Promise<void> {
  await assertQuizzesReady();
  const { error } = await withTimeout(
    supabase
      .from("quizzes")
      .update({
        is_published: isPublished,
        updated_at: new Date().toISOString(),
      })
      .eq("id", quizId)
      .eq("teacher_id", teacherId),
  );
  if (error) throw new Error(error.message);
}

/** Soft delete, matching the rest of the app: the row stays recoverable in SQL. */
export async function deleteQuiz(
  quizId: string,
  teacherId: string,
): Promise<boolean> {
  await assertQuizzesReady();
  const { error } = await withTimeout(
    supabase
      .from("quizzes")
      .update({ is_deleted: true, deleted_at: new Date().toISOString() })
      .eq("id", quizId)
      .eq("teacher_id", teacherId),
  );
  if (error) throw new Error(error.message);
  return true;
}

/** One student's answer sheet for one quiz. */
export async function listQuizResponses(quizId: string): Promise<QuizResponse[]> {
  await assertQuizzesReady();
  const { data, error } = await withTimeout(
    supabase
      .from("quiz_responses")
      .select("*")
      .eq("quiz_id", quizId)
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as QuizResponseRow[]).map(quizResponseFromRow);
}

/**
 * Response counts for several quizzes in one round trip, so the management
 * table does not fan out into N queries. Returns a map keyed by quiz id;
 * a quiz nobody answered is simply absent.
 */
export async function countQuizResponses(
  quizIds: string[],
): Promise<Record<string, number>> {
  if (quizIds.length === 0) return {};
  const { data, error } = await withTimeout(
    supabase.from("quiz_responses").select("quiz_id").in("quiz_id", quizIds),
  );
  if (error) throw new Error(error.message);
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as { quiz_id: string | null }[]) {
    if (row.quiz_id) counts[row.quiz_id] = (counts[row.quiz_id] ?? 0) + 1;
  }
  return counts;
}

/**
 * Quizzes a student can take.
 *
 * In auth mode this calls `student_quizzes()`: 0003 denies students SELECT on
 * `quizzes` because the row carries the `correctIndex` answer key, and the RPC
 * returns a sanitised copy (`correctIndex` = -1) scoped to the caller's class.
 *
 * The legacy cookie mode still reads the table directly, filtered client-side:
 * PostgREST `.in` does not match the NULL `course_id` of an unassigned quiz, and
 * `.or()` over an id list is fragile.
 */
export async function listPublishedQuizzes(
  courseIds: string[],
): Promise<Quiz[]> {
  await assertQuizzesReady();

  if (isAuthMode) {
    const { data, error } = await withTimeout(
      supabase.rpc("student_quizzes"),
    );
    if (error) throw new Error(error.message);
    return ((data ?? []) as QuizRow[]).map(quizFromRow);
  }

  const { data, error } = await withTimeout(
    supabase
      .from("quizzes")
      .select("*")
      .eq("is_published", true)
      .or("is_deleted.is.false,is_deleted.is.null")
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  const wanted = new Set(courseIds.filter(Boolean));
  return ((data ?? []) as QuizRow[])
    .map(quizFromRow)
    .filter((quiz) => !quiz.courseId || wanted.has(quiz.courseId));
}

/** Every response a student has submitted, newest first. */
export async function listStudentQuizResponses(
  studentId: string,
): Promise<QuizResponse[]> {
  if (!studentId) return [];
  await assertQuizzesReady();
  const { data, error } = await withTimeout(
    supabase
      .from("quiz_responses")
      .select("*")
      .eq("student_id", studentId)
      .order("created_at", { ascending: false }),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as QuizResponseRow[]).map(quizResponseFromRow);
}

/**
 * Saves a student's submission.
 *
 * In auth mode the score is computed by `submit_quiz_response()` in Postgres
 * from the stored answer key: the client sends only `{questionId: index}`, and
 * `quiz_responses` has no student INSERT/UPDATE policy at all. A quiz can only
 * be submitted once (the RPC raises `23505` on a repeat).
 *
 * The legacy cookie mode keeps the old client-side scoring + upsert, because
 * that deployment has no database identity to scope the RPC to.
 */
export async function submitQuizResponse(input: {
  quizId: string;
  studentId: string;
  answers: Record<string, number>;
  /** Legacy mode only: the questions, used to score the submission. */
  questions?: QuizQuestion[];
}): Promise<QuizResponse> {
  await assertQuizzesReady();

  if (isAuthMode) {
    const { data, error } = await withTimeout(
      supabase.rpc("submit_quiz_response", {
        p_quiz_id: input.quizId,
        p_answers: input.answers,
      }),
    );
    if (error) throw new Error(error.message);
    const rows = (data ?? []) as QuizResponseRow[];
    const row = Array.isArray(rows) ? rows[0] : (data as QuizResponseRow | null);
    if (!row) throw new Error("The quiz submission was not saved.");
    return quizResponseFromRow(row);
  }

  const score = scoreQuizAnswers(input.questions ?? [], input.answers);
  const { data, error } = await withTimeout(
    supabase
      .from("quiz_responses")
      .upsert(
        {
          quiz_id: input.quizId,
          student_id: input.studentId,
          answers: input.answers,
          score,
        },
        { onConflict: "quiz_id,student_id" },
      )
      .select("*")
      .single(),
  );
  if (error) throw new Error(error.message);
  return quizResponseFromRow(data as QuizResponseRow);
}

/** Number of correct answers; a missing or invalid answer counts as wrong. */
function scoreQuizAnswers(
  questions: QuizQuestion[],
  answers: Record<string, number>,
): number {
  return questions.reduce(
    (sum, question) =>
      answers[question.id] === question.correctIndex ? sum + 1 : sum,
    0,
  );
}

/**
 * The answered quiz WITH its answer key, for the post-submission review.
 *
 * `student_quizzes()` strips `correctIndex` so a student cannot read the key
 * while taking the quiz; `student_quiz_result()` only returns it once a
 * response for that quiz already exists. Legacy mode already has the key in the
 * sanitised-nothing row it read directly, so this returns null there and the
 * caller keeps the quiz it already holds.
 */
export async function getStudentQuizResult(
  quizId: string,
): Promise<Quiz | null> {
  if (!isAuthMode) return null;
  await assertQuizzesReady();

  const { data, error } = await withTimeout(
    supabase.rpc("student_quiz_result", { p_quiz_id: quizId }),
  );
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as {
    id: string;
    teacher_id: string | null;
    title: string | null;
    description: string | null;
    course_id: string | null;
    questions: unknown;
    created_at: string | null;
    updated_at: string | null;
  }[];
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) return null;
  return quizFromRow({ ...row, is_published: true } as QuizRow);
}

// -------------------------------------------------------------- realtime

/**
 * Subscribes to INSERT/UPDATE/DELETE events on one table and calls
 * `onChange` after each event (callers normally refetch their list).
 * Returns an unsubscribe function for useEffect cleanup. Only works for
 * tables added to the supabase_realtime publication — see
 * supabase/schema.sql.
 */
export function subscribeToTable(
  table: string,
  onChange: () => void,
): () => void {
  // Random suffix: two live subscriptions to the same table must not
  // share a channel name within one client.
  const channel = supabase
    .channel(`ssm-${table}-${crypto.randomUUID()}`)
    .on(
      "postgres_changes",
      { event: "*", schema: "public", table },
      onChange,
    )
    .subscribe();
  return () => {
    void supabase.removeChannel(channel);
  };
}

// ------------------------------------------------------------ user profiles
//
// `user_profiles` carries the identity bits neither people table owns: the
// avatar and the three social links. Shape confirmed against the live database
// (supabase/user-profiles-migration.sql mirrors it):
//
//   id uuid pk · user_id uuid · role text · first_name · last_name
//   avatar_url · linkedin_url · whatsapp_number · github_url
//   created_at · updated_at
//
// The uniqueness rule is `unique_user_role` on (user_id, role), NOT user_id
// alone. A bare `.upsert()` targets the primary key (`id`) and would insert a
// duplicate row, so the upsert below names both conflict columns explicitly.
//
// This app has no Supabase Auth, so `user_id` is the id of the teacher/student
// row the portal session belongs to. The table is probed at runtime: on a
// deployment built from `schema.sql` without the migration the settings pages
// fall back to the localStorage mirrors instead of failing the whole query.

export type UserProfileRole = "teacher" | "student";

export interface UserProfile {
  userId: string;
  role: UserProfileRole;
  firstName: string;
  lastName: string;
  avatarUrl?: string;
  linkedinUrl?: string;
  whatsappNumber?: string;
  githubUrl?: string;
}

interface UserProfileRow {
  user_id: string;
  role: string;
  first_name: string | null;
  last_name: string | null;
  avatar_url: string | null;
  linkedin_url: string | null;
  whatsapp_number: string | null;
  github_url: string | null;
}

const USER_PROFILE_SELECT =
  "user_id, role, first_name, last_name, avatar_url, linkedin_url, whatsapp_number, github_url";

function userProfileFromRow(row: UserProfileRow): UserProfile {
  return {
    userId: row.user_id,
    role: row.role === "student" ? "student" : "teacher",
    firstName: row.first_name ?? "",
    lastName: row.last_name ?? "",
    avatarUrl: row.avatar_url ?? undefined,
    linkedinUrl: row.linkedin_url ?? undefined,
    whatsappNumber: row.whatsapp_number ?? undefined,
    githubUrl: row.github_url ?? undefined,
  };
}

let userProfilesTablePromise: Promise<boolean> | null = null;

/** True when the live database has the `user_profiles` table. */
export async function hasUserProfilesTable(): Promise<boolean> {
  if (!userProfilesTablePromise) {
    userProfilesTablePromise = withTimeout(
      supabase.from("user_profiles").select("user_id").limit(1),
      PROBE_TIMEOUT_MS,
    )
      .then(({ error }) => !error)
      .catch(() => false);
  }
  return userProfilesTablePromise;
}

/** One profile row for a person, or null when none exists yet. */
export async function getUserProfile(
  userId: string,
  role: UserProfileRole,
): Promise<UserProfile | null> {
  if (!userId) return null;
  if (!(await hasUserProfilesTable())) return null;
  const { data, error } = await withTimeout(
    supabase
      .from("user_profiles")
      .select(USER_PROFILE_SELECT)
      .eq("user_id", userId)
      .eq("role", role)
      .maybeSingle(),
  );
  if (error) throw new Error(error.message);
  return data ? userProfileFromRow(data as UserProfileRow) : null;
}

/**
 * Every profile row for one role in a single request, for the people tables
 * (one avatar per row instead of one query per person). Returns an empty list
 * when the table has not been created yet, like `getUserProfile`.
 */
export async function listUserProfiles(
  role: UserProfileRole,
): Promise<UserProfile[]> {
  if (!(await hasUserProfilesTable())) return [];
  const { data, error } = await withTimeout(
    supabase.from("user_profiles").select(USER_PROFILE_SELECT).eq("role", role),
  );
  if (error) throw new Error(error.message);
  return ((data ?? []) as unknown as UserProfileRow[]).map(userProfileFromRow);
}

/** Creates or replaces the (user_id, role) row. */
export async function upsertUserProfile(profile: UserProfile): Promise<void> {
  if (!(await hasUserProfilesTable())) {
    throw new Error(
      "The user_profiles table is missing. Run supabase/user-profiles-migration.sql in the Supabase SQL Editor, then reload.",
    );
  }
  const { error } = await withTimeout(
    supabase.from("user_profiles").upsert(
      {
        user_id: profile.userId,
        role: profile.role,
        first_name: profile.firstName,
        last_name: profile.lastName,
        avatar_url: profile.avatarUrl ?? null,
        linkedin_url: profile.linkedinUrl ?? null,
        whatsapp_number: profile.whatsappNumber ?? null,
        github_url: profile.githubUrl ?? null,
      },
      { onConflict: "user_id,role" },
    ),
  );
  if (error) throw new Error(error.message);
}

// ------------------------------------------------------- profile pictures
//
// Profile photos live in the public `profilePictuer` bucket (note the spelling
// — bucket names are case-sensitive and this one was created that way). The
// public URL is stored in `user_profiles.avatar_url`, so the picture follows the
// person across browsers instead of staying in localStorage.
//
// Policies: supabase/profile-picture-bucket-migration.sql grants the anon key
// select/insert/update/delete on this bucket, like the other buckets. Without it
// Supabase answers "new row violates row-level security policy", so the upload
// error below points at that file.

const PROFILE_PICTURE_BUCKET = "profilePictuer";

/**
 * Uploads a picked photo and returns its public URL. Each upload gets a fresh
 * name (id + random) so replacing a photo never overwrites the object the
 * previous `avatar_url` points at.
 */
export async function uploadProfilePicture(
  userId: string,
  file: File,
): Promise<string> {
  const rawExt = file.name.includes(".")
    ? (file.name.split(".").pop() ?? "").toLowerCase()
    : "";
  const fileExt =
    rawExt.replace(/[^a-z0-9]/g, "") || file.type.split("/")[1] || "jpg";
  const fileName = `${userId}-${crypto.randomUUID()}.${fileExt}`;

  const { error } = await withTimeout(
    supabase.storage.from(PROFILE_PICTURE_BUCKET).upload(fileName, file, {
      contentType: file.type || undefined,
      upsert: true,
    }),
  );
  if (error) {
    const hint = /row-level security/i.test(error.message)
      ? " Run supabase/profile-picture-bucket-migration.sql in the Supabase SQL Editor to allow uploads to the profilePictuer bucket."
      : "";
    throw new Error(`${error.message}.${hint}`);
  }

  const { data } = supabase.storage
    .from(PROFILE_PICTURE_BUCKET)
    .getPublicUrl(fileName);
  if (!data?.publicUrl) {
    throw new Error("The uploaded photo has no public URL.");
  }
  return data.publicUrl;
}

/**
 * Best-effort removal of a photo this bucket owns. A URL the person pasted in
 * (or one already pointing at another host) is ignored, and callers treat
 * failures as non-fatal — the database row is cleared either way.
 */
export async function deleteProfilePicture(publicUrl?: string): Promise<void> {
  if (!publicUrl) return;
  const marker = `/object/public/${PROFILE_PICTURE_BUCKET}/`;
  const at = publicUrl.indexOf(marker);
  if (at < 0) return;
  const path = decodeURIComponent(publicUrl.slice(at + marker.length));
  if (!path) return;
  const { error } = await withTimeout(
    supabase.storage.from(PROFILE_PICTURE_BUCKET).remove([path]),
  );
  if (error) throw new Error(error.message);
}

let teacherAvatarColumnPromise: Promise<boolean> | null = null;

/** Probed once: `teachers.avatar_url` is newer than most live databases. */
function hasTeacherAvatarColumn(): Promise<boolean> {
  if (!teacherAvatarColumnPromise) {
    teacherAvatarColumnPromise = hasColumn("teachers", "avatar_url");
  }
  return teacherAvatarColumnPromise;
}

/**
 * Mirrors a teacher's photo URL onto `teachers.avatar_url`. The source of truth
 * stays `user_profiles.avatar_url` (that is what the portal headers render);
 * this copy exists so anything that only read the teachers row still sees the
 * photo. Databases that have not run supabase/teacher-avatar-migration.sql skip
 * the write silently (returns false) instead of failing the upload.
 */
export async function updateTeacherAvatar(
  teacherId: string,
  avatarUrl: string | null,
): Promise<boolean> {
  if (!(await hasTeacherAvatarColumn())) return false;
  const { error } = await withTimeout(
    supabase.from("teachers").update({ avatar_url: avatarUrl }).eq("id", teacherId),
  );
  if (error) throw new Error(error.message);
  return true;
}

// ------------------------------------------------------------------ backup

export type BackupTableName =
  | "students"
  | "teachers"
  | "operators"
  | "payments"
  | "payment_history"
  | "exams"
  | "publications"
  | "attendance"
  | "absence_billets"
  | "planning"
  | "branches"
  | "branch_materials"
  | "events"
  | "center_settings"
  /** Legacy key/value settings table; kept so old dumps still restore. */
  | "settings";

/**
 * Raw rows for the admin Backup & Export page. Deliberately unfiltered: a
 * backup must include soft-deleted rows too, and a bare `select *` is safe
 * against schema drift because no unknown column is ever referenced.
 *
 * `students`/`teachers` are the exception in auth mode: 0005 revokes SELECT on
 * the legacy `password` column, so `select *` would fail with 42501.
 * `backup_people()` returns the same rows as JSON with `password` removed, and
 * is operator-only. In legacy mode the plain select (password included) is
 * still what a restore needs.
 */
export async function listBackupRows(
  table: BackupTableName,
): Promise<Record<string, unknown>[]> {
  if (isAuthMode && (table === "students" || table === "teachers")) {
    const { data, error } = await withTimeout(
      supabase.rpc("backup_people", { p_kind: table }),
    );
    if (error) throw new Error(error.message);
    return (data ?? []) as Record<string, unknown>[];
  }

  // center_settings is a single pinned row: back it up as exactly that row.
  const query =
    table === "center_settings"
      ? supabase.from(table).select("*").eq("id", CENTER_SETTINGS_ID)
      : supabase.from(table).select("*");
  const { data, error } = await withTimeout(query);
  if (error) throw new Error(error.message);
  return (data ?? []) as Record<string, unknown>[];
}

/**
 * Columns the client may never write, even inside a restore. The license stamp
 * is server-issued: 0005 revokes UPDATE on these columns and
 * `activate_license_key()` computes the expiry, so a restore silently drops
 * them instead of failing the whole center_settings row.
 */
const RESTORE_READ_ONLY_COLUMNS: Partial<Record<BackupTableName, string[]>> = {
  center_settings: [
    "license_key",
    "license_plan",
    "license_status",
    "license_expires_at",
  ],
};

function stripRestoreReadOnlyColumns(
  table: BackupTableName,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const columns = RESTORE_READ_ONLY_COLUMNS[table];
  if (!columns) return row;
  const next = { ...row };
  for (const column of columns) delete next[column];
  return next;
}

/** Exact row count for a backup card, read without transferring any rows. */
export async function countBackupRows(
  table: BackupTableName,
): Promise<number> {
  // Settings / Config counts row 1 of center_settings, never the whole table.
  const query =
    table === "center_settings"
      ? supabase
          .from(table)
          .select("*", { count: "exact", head: true })
          .eq("id", CENTER_SETTINGS_ID)
      : supabase.from(table).select("*", { count: "exact", head: true });
  const { count, error } = await withTimeout(query);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/**
 * Restore-time upsert for the Backup & Export page: writes rows back to a
 * table keyed on the primary key, in batches of 500. A failed batch retries
 * row by row so the live schema can silently reject only the records it
 * cannot accept (e.g. columns that no longer exist); those are counted as
 * failed instead of aborting the whole restore.
 */
export async function upsertBackupRows(
  table: BackupTableName,
  rows: Record<string, unknown>[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ restored: number; failed: number }> {
  let restored = 0;
  let failed = 0;
  const BATCH_SIZE = 500;
  let done = 0;
  for (let at = 0; at < rows.length; at += BATCH_SIZE) {
    const batch = rows
      .slice(at, at + BATCH_SIZE)
      .map((row) => stripRestoreReadOnlyColumns(table, row));
    try {
      const { error } = await withTimeout(supabase.from(table).upsert(batch));
      if (error) throw new Error(error.message);
      restored += batch.length;
    } catch {
      for (const row of batch) {
        try {
          const { error } = await withTimeout(supabase.from(table).upsert(row));
          if (error) throw new Error(error.message);
          restored += 1;
        } catch {
          failed += 1;
        }
      }
    }
    done += batch.length;
    onProgress?.(done, rows.length);
  }
  return { restored, failed };
}

/**
 * "Full Replace" restore: empties the table, then writes the backup rows.
 * The delete uses `id is not null`, which PostgREST accepts on every table in
 * the backup (uuid and integer primary keys alike) and which Supabase's
 * "DELETE needs a filter" guard accepts. Callers download a safety backup
 * first, so this never runs without a way back.
 *
 * `center_settings` is a single pinned row whose DELETE is revoked (0005), so
 * it is upserted instead of emptied first — same end state, one less failure.
 */
export async function replaceBackupTable(
  table: BackupTableName,
  rows: Record<string, unknown>[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ restored: number; failed: number }> {
  if (table !== "center_settings") {
    const { error } = await withTimeout(
      supabase.from(table).delete().not("id", "is", null),
    );
    if (error) throw new Error(error.message);
  }
  return upsertBackupRows(table, rows, onProgress);
}

