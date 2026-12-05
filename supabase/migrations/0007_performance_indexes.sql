-- ============================================================================
-- 0007 — Query performance indexes (SAFE TODAY)
-- ============================================================================
-- Independent of the auth rollout: these are plain secondary indexes on
-- columns the SPA already filters/orders by, so they change no access rule and
-- can be applied on a legacy (cookie login) deployment or after 0002–0006.
--
-- Idempotent: `create index if not exists`, so re-running is safe.
--
-- WHY
--   Every list the app renders filters server-side on one of these columns and
--   previously scanned the whole table:
--     students(training_id)          Branches class roster, countStudentsForTrainings
--     courses(training_id)           listTeacherCourses / loadScheduledCourses
--     payments(student_id, created_at)  a student's own payments, newest first
--     grades(exam_id, student_id)    listGradesForExam / saveGradesForExam
--     planning(training_id, date)    listPlanningForClass week grid
--   The two extra indexes cover the same reads' other half: the operator Pay
--   list orders every active payment by created_at, the teacher Planning page
--   filters by teacher_id, and the teacher portal scopes exams by teacher_id.
--
-- NOTE
--   `create index` (not concurrently) takes a SHARE lock for the build. On a
--   center-sized table (tens of thousands of rows) that is well under a second;
--   run this outside portal hours if the tables are much larger than that.
-- ============================================================================

-- ------------------------------------------------------------- students ----
-- Branches → one class file; the enrolment counter per training.
create index if not exists students_training_idx
  on public.students (training_id);

-- -------------------------------------------------------------- courses ----
-- Teacher courses + the student Cours grid, both scoped by class.
create index if not exists courses_training_idx
  on public.courses (training_id);

-- ------------------------------------------------------------- payments ----
-- One student's own payments, newest first (student portal + dashboard KPI).
create index if not exists payments_student_created_idx
  on public.payments (student_id, created_at desc);

-- Operator Pay list: every active payment, newest first.
create index if not exists payments_created_idx
  on public.payments (created_at desc);

-- --------------------------------------------------------------- grades ----
-- One exam's score matrix, and the (exam_id, student_id) delete in
-- saveGradesForExam.
create index if not exists grades_exam_student_idx
  on public.grades (exam_id, student_id);

-- A single student's scores across exams (student portal exam results).
create index if not exists grades_student_idx
  on public.grades (student_id);

-- ------------------------------------------------------------- planning ----
-- The student week agenda, scoped to the class.
create index if not exists planning_training_date_idx
  on public.planning (training_id, date);

-- The teacher Planning page, scoped to the signed-in teacher.
create index if not exists planning_teacher_date_idx
  on public.planning (teacher_id, date);

-- ---------------------------------------------------------------- exams ----
-- listExams() / the teacher portal's exam tables are scoped to teacher_id.
create index if not exists exams_teacher_idx
  on public.exams (teacher_id);

-- ============================================================================
-- Verification — every row below should report TRUE.
--
--   select indexname, indexdef
--     from pg_indexes
--    where schemaname = 'public'
--      and indexname in (
--        'students_training_idx',
--        'courses_training_idx',
--        'payments_student_created_idx',
--        'payments_created_idx',
--        'grades_exam_student_idx',
--        'grades_student_idx',
--        'planning_training_date_idx',
--        'planning_teacher_date_idx',
--        'exams_teacher_idx'
--      )
--    order by indexname;
--
-- To confirm a query actually uses one (replace the training id):
--
--   explain analyze
--   select id, full_name from public.students where training_id = '<uuid>';
-- ============================================================================
