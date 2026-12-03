import { useCallback, useEffect, useMemo, useState } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import CourseCardsGrid from "@/components/CourseCardsGrid";
import ErrorBoundary from "@/components/ErrorBoundary";
import CourseDetailPage from "@/components/CourseDetailPage";
import { DataError, DataLoading } from "@/components/DataState";
import {
  classNameFor,
  errorMessage,
  listBranches,
  listBranchMaterials,
  listScheduledCourseSubjects,
  subscribeToTable,
} from "@/lib/api";
import type { BranchMaterialRecord } from "@/lib/api";
import {
  cleanMaterialLabel,
  courseKey,
  materialAliasKey,
  materialNamesMatch,
  normalizeCourseName,
  subjectNamesMatch,
} from "@/lib/courseDisplay";
import { loadScheduledCourses } from "@/lib/trainings";
import type { ScheduledCourseView } from "@/lib/trainings";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Student } from "@/pages/students/StudentForm";
import { useRefetchOnFocus } from "@/hooks/useRefetchOnFocus";
import { useNestedView } from "@/hooks/viewHistory";
import { loadCurrentStudent } from "./currentStudent";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Filter } from "lucide-react";

// One page of course cards. 100+ courses stay fast because only this many are
// mounted at once; "Load more" appends the next page.
const COURSE_PAGE_SIZE = 12;

/**
 * One option of the MATIÈRES filter: a curriculum material of the student's
 * branch. The dropdown is built exclusively from `branch_materials` — never
 * from course titles, JSON attachment payloads or planning text — so it stays
 * at the ~6–8 subjects of the class no matter how many courses exist.
 */
interface CatalogMaterial {
  /** Alias-folded key used as the filter value and for counting. */
  key: string;
  id: string;
  name: string;
  teacherId: string | null;
}

/**
 * The branch(es) that mirror the student's class and their material catalog.
 * The catalog is loaded BEFORE the courses so the class filter can already keep
 * a course whose teacher is assigned one of these materials. A training can be
 * mirrored by more than one branch row (CAP/BTP/BTS levels), so every match is
 * merged; the dropdown dedupes the materials afterwards.
 */
async function loadClassMaterials(
  record: Student,
): Promise<BranchMaterialRecord[]> {
  if (!record.trainingId && !record.training) return [];
  const branches = await listBranches();
  // A missing FK must not stop the lookup: the normalized training name is
  // the fallback for legacy records.
  const wantedTraining = normalizeCourseName(record.training);
  const matching = branches.filter(
    (b) =>
      (record.trainingId && b.trainingId === record.trainingId) ||
      (wantedTraining &&
        Boolean(record.training) &&
        subjectNamesMatch(b.name, record.training) &&
        (!record.programId || !b.programId || b.programId === record.programId)),
  );
  if (matching.length === 0) return [];
  const lists = await Promise.all(
    matching.map((branch) =>
      listBranchMaterials(branch.id).catch(
        () => [] as BranchMaterialRecord[],
      ),
    ),
  );
  return lists.flat();
}

export default function CoursesPage() {
  const { t } = useI18n();
  // undefined = session record still loading; null = record is gone.
  const [student, setStudent] = useState<Student | null | undefined>(undefined);
  const [courses, setCourses] = useState<ScheduledCourseView[] | null>(null);
  // The course opened as a detail view, or null while the grid is showing.
  const [selected, setSelected] = useState<ScheduledCourseView | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Subject (matière) filter state. "all" is the default so the grid shows
  // every course on load instead of starting on a non-matching filter.
  const [materials, setMaterials] = useState<BranchMaterialRecord[]>([]);
  const [subject, setSubject] = useState<string>("all");
  // The subjects the class actually follows (own sessions + shared modules).
  // Together with the branch's material catalog this builds the dropdown; a
  // course title is never offered as a matière.
  const [plannedSubjects, setPlannedSubjects] = useState<string[]>([]);

  // Course details is a sub-page of Courses: it registers with the shared
  // history stack so the header back arrow closes it like the in-page Back.
  useNestedView(
    selected !== null,
    "course-detail",
    t("Course details"),
    () => setSelected(null),
  );

  const refresh = useCallback(
    async (record: Student, mats: BranchMaterialRecord[]) => {
      try {
        setError(null);
        // The planification is the curriculum source of truth: it resolves the
        // class's course subjects plus the transverse modules shared with other
        // BTS specializations. A failed schedule read must not blank the page,
        // so it degrades to an empty subject list.
        const resolvedSubjects = await listScheduledCourseSubjects(
          classNameFor(record.program, record.training),
          {
            program: record.program,
            programId: record.programId,
            trainingId: record.trainingId,
          },
        ).catch(() => ({ planned: [] as string[], options: [] as string[] }));
        setPlannedSubjects(resolvedSubjects.planned);
        const list = await loadScheduledCourses(
          record.program,
          record.training,
          {
            programId: record.programId,
            trainingId: record.trainingId,
            scheduledSubjects: resolvedSubjects.planned,
            classMaterials: mats
              .map((material) => cleanMaterialLabel(material.name))
              .filter(Boolean),
            classTeacherIds: mats
              .map((material) => material.teacherId)
              .filter((id): id is string => Boolean(id)),
          },
        );
        setCourses(list);
        // Keep an open course in sync with the teacher's live edits. courseKey
        // is used instead of a bare `c.id === open.id` because the seeded
        // schedule entries have no id: every one of them is undefined, so that
        // test matched the first seeded course and the open detail silently
        // jumped to a different course on the next realtime update or tab
        // refocus. Falls back to the open snapshot when the course is gone.
        setSelected((open) => {
          if (!open) return null;
          return list.find((c) => courseKey(c) === courseKey(open)) ?? open;
        });
      } catch (err) {
        setError(errorMessage(err));
      }
    },
    [],
  );

  // One sequential load: session record -> class material catalog -> courses.
  // The order matters, because the catalog is what tells the course query that
  // a teacher assigned to a material of this class belongs here.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let record: Student | null = null;
      try {
        record = await loadCurrentStudent();
      } catch {
        record = null;
      }
      if (cancelled) return;
      setStudent(record);
      if (!record) return;
      // A missing branches schema only means no catalog; the fallback subject
      // list still drives the page.
      const mats = await loadClassMaterials(record).catch(
        () => [] as BranchMaterialRecord[],
      );
      if (cancelled) return;
      setMaterials(mats);
      await refresh(record, mats);
    })();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  useEffect(() => {
    if (!student) return;
    return subscribeToTable("courses", () =>
      void refresh(student, materials),
    );
  }, [student, materials, refresh]);

  useRefetchOnFocus(() => {
    if (student) void refresh(student, materials);
  });

  // Build a teacher name map from materials (material teacher) and courses (course teacherId)
  const teacherNameMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of materials) {
      if (m.teacherId && m.teacherName) {
        map.set(m.teacherId, m.teacherName);
      }
    }
    return map;
  }, [materials]);

  // The MATIÈRES dropdown is the student's branch curriculum, nothing else:
  // deduplicated by alias-folded key ("Arabe" vs "Arabic" is one option) and
  // sanitized so a legacy JSON payload can never become a label. Planning text
  // and course titles are deliberately excluded.
  const catalog = useMemo<CatalogMaterial[]>(() => {
    const seen = new Map<string, CatalogMaterial>();
    for (const material of materials) {
      const name = cleanMaterialLabel(material.name);
      const key = materialAliasKey(name);
      if (!key || seen.has(key)) continue;
      seen.set(key, {
        key,
        id: material.id,
        name,
        teacherId: material.teacherId,
      });
    }
    return [...seen.values()];
  }, [materials]);

  // Map each loaded course to the catalog materials it belongs to. The clean
  // `material_id` reference is authoritative; a legacy row falls back to its
  // subject snapshot, then to the teacher assigned to the material. Course
  // titles and attachment blobs are never used to attribute a course.
  const courseSubjects = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const course of courses ?? []) {
      const keys = new Set<string>();
      // A legacy row stored the attachment payload in `subject`; sanitize it so
      // the raw JSON neither renders nor breaks the name comparison.
      const subject = cleanMaterialLabel(course.subject);
      for (const material of catalog) {
        const byId = Boolean(
          course.materialId && course.materialId === material.id,
        );
        const bySubject =
          Boolean(subject) && materialNamesMatch(subject, material.name);
        const byTeacher =
          !course.materialId &&
          !subject &&
          Boolean(
            course.teacherId &&
              material.teacherId &&
              course.teacherId === material.teacherId,
          );
        if (byId || bySubject || byTeacher) keys.add(material.key);
      }
      map.set(courseKey(course), keys);
    }
    return map;
  }, [courses, catalog]);

  // Counts group the student's courses by their clean material reference, so
  // "Développement Web" shows its real number of courses instead of 0.
  const subjectOptions = useMemo(() => {
    const all = courses ?? [];
    const options = catalog
      .map((material) => ({
        value: material.key,
        label: material.name,
        count: all.filter((course) =>
          courseSubjects.get(courseKey(course))?.has(material.key),
        ).length,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return [
      { value: "all", label: t("All subjects"), count: all.length },
      ...options,
    ];
  }, [catalog, courseSubjects, courses, t]);

  const selectItems = useMemo(
    () => subjectOptions.map(({ value, label }) => ({ value, label })),
    [subjectOptions],
  );

  // A matière that disappears (material deleted, class changed) must not leave
  // the grid stuck on an empty filter. Derived during render rather than
  // written back to state from an effect.
  const activeSubject = subjectOptions.some(
    (option) => option.value === subject,
  )
    ? subject
    : "all";

  const filteredCourses = useMemo(() => {
    if (!courses) return null;
    if (activeSubject === "all") return courses;
    return courses.filter((course) =>
      courseSubjects.get(courseKey(course))?.has(activeSubject),
    );
  }, [courses, courseSubjects, activeSubject]);

  // The grid stays fast with 100+ courses: only one page of cards is mounted at
  // a time and "Load more" appends the next page. The page size is keyed by the
  // active filter, so switching matière resets to the first page without an
  // effect (and without a cascading render).
  const [pagination, setPagination] = useState({
    subject: "all",
    count: COURSE_PAGE_SIZE,
  });
  const visibleCount =
    pagination.subject === activeSubject
      ? pagination.count
      : COURSE_PAGE_SIZE;
  const visibleCourses = filteredCourses
    ? filteredCourses.slice(0, visibleCount)
    : null;
  const remainingCourses = filteredCourses
    ? filteredCourses.length - (visibleCourses?.length ?? 0)
    : 0;

  return (
    <div>
      {/* The detail view owns its own breadcrumb ("Back to courses"), so the
          listing heading is hidden while a course is open. */}
      {!selected && (
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-semibold">{t("Courses")}</h2>
          {student && student !== undefined && (
            <p className="mt-1 text-sm text-muted-foreground">
              {t("Assigned to {training} ({program})", {
                training: student.training || "—",
                program: student.program || "—",
              })}
            </p>
          )}
        </div>

        {/* Subject filter dropdown — top-right of header, aligned with the
            title. It only exists when the student's branch has a curriculum
            catalog; "All subjects" is the default and each option carries the
            number of course cards filed under that material. */}
        {catalog.length > 0 ? (
        <div className="flex items-center gap-2 pt-1">
          <Select
              value={activeSubject}
              items={selectItems}
              onValueChange={(value) => setSubject(value ?? "all")}
            >
              <SelectTrigger
                aria-label={t("Filter by subject")}
                className="h-9 max-w-[18rem] gap-2 border-zinc-200 bg-zinc-50 px-3 text-zinc-900 transition-colors hover:bg-zinc-100 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
              >
                <Filter className="h-4 w-4 shrink-0 text-zinc-500 dark:text-zinc-400" />
                <span className="shrink-0 text-[11px] font-semibold tracking-wide text-zinc-500 uppercase dark:text-zinc-400">
                  {t("Subjects")}
                </span>
                <SelectValue className="min-w-0 truncate font-medium" />
              </SelectTrigger>
              <SelectContent
                position="popper"
                side="bottom"
                align="end"
                sideOffset={8}
                className="z-50 max-h-[320px] min-w-[240px] overflow-y-auto border border-zinc-200 bg-white shadow-sm ring-0 dark:border-zinc-800 dark:bg-zinc-950"
              >
                {subjectOptions.map((option) => (
                  <SelectItem
                    key={option.value}
                    value={option.value}
                    className="gap-2 py-1.5 text-zinc-900 focus:bg-zinc-100 focus:text-zinc-900 dark:text-zinc-100 dark:focus:bg-zinc-900 dark:focus:text-zinc-100"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {option.label}
                    </span>
                    <span
                      className={cn(
                        "shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium tabular-nums",
                        option.count === 0
                          ? "border-zinc-200 text-zinc-400 dark:border-zinc-800 dark:text-zinc-600"
                          : "border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300",
                      )}
                    >
                      {option.count}
                    </span>
                  </SelectItem>
                ))}
              </SelectContent>
          </Select>
        </div>
        ) : null}
      </div>
      )}

      {student === null ? (
        <p className="mt-4 text-sm text-muted-foreground">
          {t(
            "Your student record could not be found. It may have been removed by the administration.",
          )}
        </p>
      ) : student === undefined ? (
        <DataLoading label={t("Loading courses…")} />
      ) : (
        <>
          {error && (
            <div className="mt-4">
              <DataError message={error} />
            </div>
          )}

          {filteredCourses === null ? (
            !error && <DataLoading label={t("Loading courses…")} />
          ) : selected ? (
            <div className="mt-4">
              {/* Coarse backstop: if the detail view itself throws, keep a way
                  back to the grid instead of an unmounted (blank) tree. The
                  key remounts the boundary when another course is opened, so a
                  previous failure is not shown against the new course. */}
              <ErrorBoundary
                key={courseKey(selected)}
                fallback={(error) => (
                  <Card>
                    <CardContent className="space-y-3 py-6">
                      <p className="text-sm font-medium">
                        {t("This course could not be displayed.")}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {error.message || t("An unexpected error occurred.")}
                      </p>
                      <Button size="sm" onClick={() => setSelected(null)}>
                        {t("Back to courses")}
                      </Button>
                    </CardContent>
                  </Card>
                )}
              >
                <CourseDetailPage
                  course={selected}
                  studentId={student.id}
                  studentName={student.fullName}
                  onBack={() => setSelected(null)}
                  backLabel={t("Back to courses")}
                />
              </ErrorBoundary>
            </div>
          ) : filteredCourses.length === 0 ? (
            <Card className="mt-4 max-w-xl border-zinc-200 bg-white dark:border-zinc-800 dark:bg-zinc-950">
              <CardContent className="py-8 text-center">
                <p className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
                  {activeSubject !== "all"
                    ? t("No courses available for this subject")
                    : plannedSubjects.length > 0 || materials.length > 0
                      ? t(
                          "No course materials have been uploaded for your scheduled subjects yet.",
                        )
                      : t("No courses scheduled yet")}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">
                  {activeSubject !== "all"
                    ? t("Try selecting a different subject or view all subjects.")
                    : plannedSubjects.length > 0 || materials.length > 0
                      ? t(
                          "Your planification lists subjects, but no course has been published for them so far.",
                        )
                      : t(
                          "Nothing has been planned for your program and training so far. Please check back later.",
                        )}
                </p>
                {activeSubject !== "all" ? (
                  <Button
                    variant="outline"
                    className="mt-4 border-zinc-300 text-zinc-900 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-900"
                    onClick={() => setSubject("all")}
                  >
                    {t("Show all subjects")}
                  </Button>
                ) : null}
              </CardContent>
            </Card>
          ) : (
            <div className="mt-4">
              <CourseCardsGrid
                courses={visibleCourses ?? []}
                training={student.training}
                onOpenCourse={setSelected}
                teacherNameMap={teacherNameMap}
              />
              {remainingCourses > 0 ? (
                <div className="mt-6 flex flex-col items-center gap-2">
                  <Button
                    variant="outline"
                    className="border-zinc-300 text-zinc-900 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-100 dark:hover:bg-zinc-900"
                    onClick={() =>
                      setPagination({
                        subject: activeSubject,
                        count: visibleCount + COURSE_PAGE_SIZE,
                      })
                    }
                  >
                    {t("Load more courses")}
                  </Button>
                  <p className="text-xs text-muted-foreground">
                    {t("{shown} of {total} courses", {
                      shown: visibleCourses?.length ?? 0,
                      total: filteredCourses.length,
                    })}
                  </p>
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
    </div>
  );
}
