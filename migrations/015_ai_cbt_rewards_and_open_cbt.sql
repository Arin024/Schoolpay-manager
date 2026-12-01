-- ============================================================================
-- MIGRATION 015: AI CURRICULUM-STANDARD CBT, STUDENT REWARDS & OPEN PUBLIC CBT
-- Strictly non-destructive, idempotent additive schema for Neon PostgreSQL.
-- Preserves 100% of existing tenant, student, academic, CBT & financial data.
-- ============================================================================

-- 1. Enrich School CBT Exams with Curriculum Standard, Stage/Age, AI & Auto-Sync metadata
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS curriculum_standard TEXT DEFAULT 'BLENDED_GLOBAL';
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS education_stage TEXT;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS target_age_range TEXT;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS difficulty_level TEXT DEFAULT 'STANDARD';
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS topic_focus TEXT;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS is_ai_generated INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS auto_sync_to_results INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS rewards_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE cbt_exams ADD COLUMN IF NOT EXISTS reward_config_json TEXT;

-- 2. Enrich School CBT Questions with Curriculum Topic & Cognitive Rigor tags
ALTER TABLE cbt_questions ADD COLUMN IF NOT EXISTS topic_tag TEXT;
ALTER TABLE cbt_questions ADD COLUMN IF NOT EXISTS cognitive_level TEXT DEFAULT 'APPLICATION';
ALTER TABLE cbt_questions ADD COLUMN IF NOT EXISTS curriculum_standard TEXT;
ALTER TABLE cbt_questions ADD COLUMN IF NOT EXISTS is_ai_generated INTEGER NOT NULL DEFAULT 0;

-- 3. Enrich School CBT Attempts with Rewards, XP, Certificate Code & Topic Mastery
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS xp_earned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS reward_tier TEXT;
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS reward_badge_label TEXT;
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS reward_stars INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS certificate_code TEXT;
ALTER TABLE cbt_attempts ADD COLUMN IF NOT EXISTS topic_breakdown_json TEXT;

CREATE INDEX IF NOT EXISTS idx_cbt_attempts_cert ON cbt_attempts(certificate_code);

-- 4. School Student CBT Rewards & Merit Ledger (Tenant-Isolated)
CREATE TABLE IF NOT EXISTS cbt_student_rewards (
  id TEXT PRIMARY KEY,
  school_id TEXT NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  student_id TEXT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  student_name TEXT NOT NULL,
  class_id TEXT,
  class_name TEXT,
  cbt_exam_id TEXT REFERENCES cbt_exams(id) ON DELETE SET NULL,
  cbt_attempt_id TEXT REFERENCES cbt_attempts(id) ON DELETE SET NULL,
  source_type TEXT NOT NULL DEFAULT 'CBT_AUTO',
  reward_tier TEXT NOT NULL DEFAULT 'BRONZE_PASS',
  badge_title TEXT NOT NULL,
  xp_points INTEGER NOT NULL DEFAULT 0,
  stars INTEGER NOT NULL DEFAULT 1,
  percentage_achieved NUMERIC,
  subject_name TEXT,
  certificate_code TEXT,
  remarks TEXT,
  awarded_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  awarded_by_name TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_cbt_rewards_school_student ON cbt_student_rewards(school_id, student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cbt_rewards_school_xp ON cbt_student_rewards(school_id, xp_points DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_cbt_rewards_attempt_unique ON cbt_student_rewards(cbt_attempt_id) WHERE cbt_attempt_id IS NOT NULL;

-- 5. OPEN PUBLIC CBT ASSESSMENT HUB (OUTSIDE SCHOOL PORTAL — ZERO TENANT OVERLAP)
-- Monetized via Bachs.io for independent learners, parents & exam candidates

CREATE TABLE IF NOT EXISTS public_cbt_orders (
  id TEXT PRIMARY KEY,
  pass_code TEXT NOT NULL UNIQUE,
  package_code TEXT NOT NULL,
  package_name TEXT NOT NULL,
  candidate_name TEXT NOT NULL,
  candidate_email TEXT NOT NULL,
  candidate_phone TEXT,
  amount_kobo INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'NGN',
  provider TEXT NOT NULL DEFAULT 'BACHS',
  provider_reference TEXT UNIQUE,
  internal_reference TEXT UNIQUE,
  payment_status TEXT NOT NULL DEFAULT 'PENDING',
  credits_total INTEGER NOT NULL DEFAULT 1,
  credits_used INTEGER NOT NULL DEFAULT 0,
  credits_remaining INTEGER NOT NULL DEFAULT 1,
  max_questions_per_exam INTEGER NOT NULL DEFAULT 20,
  checkout_url TEXT,
  expires_at TIMESTAMP,
  paid_at TIMESTAMP,
  metadata_json TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_public_cbt_orders_email ON public_cbt_orders(LOWER(candidate_email), created_at DESC);
CREATE INDEX IF NOT EXISTS idx_public_cbt_orders_status ON public_cbt_orders(payment_status, created_at DESC);

CREATE TABLE IF NOT EXISTS public_cbt_exams (
  id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES public_cbt_orders(id) ON DELETE SET NULL,
  pass_code TEXT,
  is_free_sample INTEGER NOT NULL DEFAULT 0,
  session_token TEXT NOT NULL UNIQUE,
  candidate_name TEXT NOT NULL,
  candidate_email TEXT,
  candidate_age_range TEXT NOT NULL,
  education_stage TEXT NOT NULL,
  class_level TEXT NOT NULL,
  subject_name TEXT NOT NULL,
  curriculum_standard TEXT NOT NULL DEFAULT 'BLENDED_GLOBAL',
  difficulty_level TEXT NOT NULL DEFAULT 'STANDARD',
  topic_focus TEXT,
  title TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 20,
  question_count INTEGER NOT NULL DEFAULT 10,
  pass_mark_percent NUMERIC NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'IN_PROGRESS',
  started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP NOT NULL,
  submitted_at TIMESTAMP,
  time_spent_seconds INTEGER NOT NULL DEFAULT 0,
  answers_json TEXT DEFAULT '{}',
  total_questions INTEGER NOT NULL DEFAULT 0,
  answered_count INTEGER NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  unanswered_count INTEGER NOT NULL DEFAULT 0,
  score_obtained NUMERIC NOT NULL DEFAULT 0,
  max_score NUMERIC NOT NULL DEFAULT 0,
  percentage NUMERIC NOT NULL DEFAULT 0,
  grade TEXT,
  international_band TEXT,
  passed INTEGER NOT NULL DEFAULT 0,
  xp_earned INTEGER NOT NULL DEFAULT 0,
  reward_tier TEXT,
  reward_badge_label TEXT,
  reward_stars INTEGER NOT NULL DEFAULT 0,
  certificate_code TEXT UNIQUE,
  topic_breakdown_json TEXT,
  client_ip TEXT,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_public_cbt_exams_pass ON public_cbt_exams(pass_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_public_cbt_exams_ip_free ON public_cbt_exams(client_ip, is_free_sample, created_at DESC);

CREATE TABLE IF NOT EXISTS public_cbt_questions (
  id TEXT PRIMARY KEY,
  public_exam_id TEXT NOT NULL REFERENCES public_cbt_exams(id) ON DELETE CASCADE,
  question_order INTEGER NOT NULL DEFAULT 1,
  question_type TEXT NOT NULL DEFAULT 'MCQ',
  question_text TEXT NOT NULL,
  option_a TEXT,
  option_b TEXT,
  option_c TEXT,
  option_d TEXT,
  correct_answer TEXT NOT NULL,
  explanation TEXT,
  topic_tag TEXT,
  cognitive_level TEXT DEFAULT 'APPLICATION',
  marks NUMERIC NOT NULL DEFAULT 1,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_public_cbt_questions_exam ON public_cbt_questions(public_exam_id, question_order);
