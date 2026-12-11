-- 生产业务库结构（设计物，尚未执行）。
-- 已有模拟版 SQLite 台账保持独立；本文件不会被现有脚本自动执行。
-- 应用到实际数据库前必须：备份、在空库演练、复核索引与锁行为、由批准人执行迁移。

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     text PRIMARY KEY,
  applied_at  timestamptz NOT NULL DEFAULT now()
);

-- 一次十万张总目标。limit/reserved/settled 统一以微货币单位保存。
CREATE TABLE campaigns (
  id                        text PRIMARY KEY,
  name                      text NOT NULL,
  mode                      text NOT NULL CHECK (mode = 'production'),
  status                    text NOT NULL CHECK (status IN ('draft','running','paused','draining','completed','aborted')),
  target_accepted_count     integer NOT NULL CHECK (target_accepted_count > 0),
  max_successful_candidates integer NOT NULL CHECK (max_successful_candidates > 0),
  max_generation_requests   integer NOT NULL CHECK (max_generation_requests > 0),
  budget_currency           char(3) NOT NULL,
  budget_limit_micros       bigint NOT NULL CHECK (budget_limit_micros > 0),
  budget_reserved_micros    bigint NOT NULL DEFAULT 0 CHECK (budget_reserved_micros >= 0),
  budget_settled_micros     bigint NOT NULL DEFAULT 0 CHECK (budget_settled_micros >= 0),
  revision                  bigint NOT NULL DEFAULT 1,
  created_by                text NOT NULL,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT campaigns_budget_within_limit
    CHECK (budget_reserved_micros + budget_settled_micros <= budget_limit_micros)
);

CREATE TABLE campaign_scenario_quotas (
  campaign_id    text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  scenario_id    text NOT NULL,
  accepted_count integer NOT NULL CHECK (accepted_count > 0),
  PRIMARY KEY (campaign_id, scenario_id)
);

-- 不可变策略快照：任何影响语义的改动都产生新版本。
CREATE TABLE policy_versions (
  id              text PRIMARY KEY,
  kind            text NOT NULL CHECK (kind IN ('scenario','review','prompt','planner','judge','export')),
  version         text NOT NULL,
  config          jsonb NOT NULL,
  config_sha256   char(64) NOT NULL CHECK (config_sha256 ~ '^[a-f0-9]{64}$'),
  approved_by     text NOT NULL,
  approved_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, version)
);

CREATE TABLE source_groups (
  id         text PRIMARY KEY,
  split      text NOT NULL CHECK (split IN ('train','validation','test')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sources (
  id                      text PRIMARY KEY,
  group_id                text NOT NULL REFERENCES source_groups(id) ON DELETE RESTRICT,
  original_object_key     text NOT NULL,
  original_sha256         char(64) NOT NULL CHECK (original_sha256 ~ '^[a-f0-9]{64}$'),
  submitted_object_key    text NOT NULL,
  submitted_sha256        char(64) NOT NULL CHECK (submitted_sha256 ~ '^[a-f0-9]{64}$'),
  width                   integer NOT NULL CHECK (width > 0),
  height                  integer NOT NULL CHECK (height > 0),
  format                  text NOT NULL,
  transform_version       text NOT NULL,
  rights_evidence_id      text NOT NULL,
  upload_authorized       boolean NOT NULL DEFAULT false,
  training_use_authorized boolean NOT NULL DEFAULT false,
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (group_id, original_sha256)
);

CREATE INDEX sources_group_idx ON sources (group_id);

CREATE TABLE source_analyses (
  id                text PRIMARY KEY,
  source_id         text NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  cache_key         text NOT NULL,
  model_id          text NOT NULL,
  schema_version    text NOT NULL,
  output            jsonb NOT NULL,
  validation_state  text NOT NULL CHECK (validation_state IN ('valid','repaired','needs_human')),
  prompt_tokens     integer CHECK (prompt_tokens >= 0),
  completion_tokens integer CHECK (completion_tokens >= 0),
  cost_micros       bigint CHECK (cost_micros >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (source_id, cache_key)
);

CREATE TABLE prompt_plans (
  id           text PRIMARY KEY,
  source_id    text NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  analysis_id  text NOT NULL REFERENCES source_analyses(id) ON DELETE RESTRICT,
  scenario_id  text NOT NULL,
  policy_id    text NOT NULL REFERENCES policy_versions(id) ON DELETE RESTRICT,
  variants     jsonb NOT NULL,
  state        text NOT NULL CHECK (state IN ('prepared','needs_human','approved','rejected')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX prompt_plans_source_idx ON prompt_plans (source_id, created_at);

CREATE TABLE batches (
  id                text PRIMARY KEY,
  campaign_id       text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  policy_hash       char(64) NOT NULL CHECK (policy_hash ~ '^[a-f0-9]{64}$'),
  planned_candidates integer NOT NULL CHECK (planned_candidates > 0),
  status            text NOT NULL CHECK (status IN ('draft','approved','running','paused','completed','aborted')),
  approved_by       text,
  approved_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT batches_approval_required
    CHECK (status IN ('draft','aborted') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);

CREATE TABLE tasks (
  id            text PRIMARY KEY,
  campaign_id   text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  batch_id      text NOT NULL REFERENCES batches(id) ON DELETE RESTRICT,
  source_id     text NOT NULL REFERENCES sources(id) ON DELETE RESTRICT,
  scenario_id   text NOT NULL,
  variant_index integer NOT NULL CHECK (variant_index >= 0),
  plan_id       text NOT NULL REFERENCES prompt_plans(id) ON DELETE RESTRICT,
  instruction   text NOT NULL CHECK (length(btrim(instruction)) > 0),
  preserve_attributes jsonb NOT NULL DEFAULT '[]'::jsonb,
  dedup_key     char(64) NOT NULL CHECK (dedup_key ~ '^[a-f0-9]{64}$'),
  state         text NOT NULL DEFAULT 'planned' CHECK (state IN ('planned','ready','done','cancelled')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tasks_dedup_uq UNIQUE (dedup_key)
);

CREATE INDEX tasks_campaign_page_idx ON tasks (campaign_id, created_at, id);
CREATE INDEX tasks_batch_state_idx ON tasks (batch_id, state);

CREATE TABLE attempts (
  id                    text PRIMARY KEY,
  task_id               text NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  attempt_no            integer NOT NULL CHECK (attempt_no >= 1),
  state                 text NOT NULL CHECK (state IN ('queued','submitting','submitted','running','generated','stored','unknown','failed','cancelled')),
  acceptance            text NOT NULL DEFAULT 'unknown' CHECK (acceptance IN ('accepted','not_accepted','unknown')),
  provider_profile_id   text NOT NULL,
  provider_job_id       text,
  idempotency_key       text NOT NULL,
  model_id              text NOT NULL,
  parameters            jsonb NOT NULL DEFAULT '{}'::jsonb,
  reserved_micros       bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  settled_micros        bigint CHECK (settled_micros >= 0),
  error_class           text,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attempts_number_uq UNIQUE (task_id, attempt_no),
  CONSTRAINT attempts_idempotency_uq UNIQUE (provider_profile_id, idempotency_key)
);

CREATE UNIQUE INDEX attempt_live_uq ON attempts (task_id)
  WHERE state IN ('queued','submitting','submitted','running','unknown');
CREATE UNIQUE INDEX provider_job_uq ON attempts (provider_profile_id, provider_job_id)
  WHERE provider_job_id IS NOT NULL;
CREATE INDEX attempts_state_idx ON attempts (state, updated_at);
CREATE INDEX attempts_task_idx ON attempts (task_id, attempt_no);

CREATE TABLE artifacts (
  id                  text PRIMARY KEY,
  attempt_id          text NOT NULL REFERENCES attempts(id) ON DELETE RESTRICT,
  candidate_index     integer NOT NULL CHECK (candidate_index >= 0),
  object_key          text NOT NULL,
  sha256              char(64) NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  width               integer NOT NULL CHECK (width > 0),
  height              integer NOT NULL CHECK (height > 0),
  format              text NOT NULL,
  bytes               bigint NOT NULL CHECK (bytes > 0),
  storage_state       text NOT NULL CHECK (storage_state IN ('pending','stored','missing')),
  quality_status      text NOT NULL DEFAULT 'uninspected' CHECK (quality_status IN ('uninspected','basic_failed','ai_pending','auto_pass_pending_audit','needs_human','rejected','accepted','revoked')),
  revision            bigint NOT NULL DEFAULT 1,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT artifacts_candidate_uq UNIQUE (attempt_id, candidate_index)
);

CREATE INDEX artifacts_review_idx ON artifacts (quality_status, created_at, id);

CREATE TABLE automated_checks (
  id            text PRIMARY KEY,
  artifact_id   text NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  check_type    text NOT NULL CHECK (check_type IN ('basic','ocr','detection','semantic','dedupe')),
  rule_version  text NOT NULL,
  model_id      text,
  outcome       text NOT NULL CHECK (outcome IN ('pass','fail','uncertain')),
  reason_codes  jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence      jsonb NOT NULL DEFAULT '{}'::jsonb,
  cost_micros   bigint CHECK (cost_micros >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX automated_checks_artifact_idx ON automated_checks (artifact_id, check_type);

CREATE TABLE reviews (
  id                 text PRIMARY KEY,
  artifact_id        text NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  artifact_revision  bigint NOT NULL,
  policy_id          text NOT NULL REFERENCES policy_versions(id) ON DELETE RESTRICT,
  decision           text NOT NULL CHECK (decision IN ('approve','reject','redo','revoke')),
  actor_id           text NOT NULL,
  reason             text NOT NULL CHECK (length(btrim(reason)) > 0),
  supersedes_id      text REFERENCES reviews(id) ON DELETE RESTRICT,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX reviews_artifact_idx ON reviews (artifact_id, created_at DESC);

CREATE TABLE review_claims (
  artifact_id  text PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
  claimed_by   text NOT NULL,
  claim_token  text NOT NULL,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE quality_audits (
  id                text PRIMARY KEY,
  campaign_id       text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  policy_hash       char(64) NOT NULL CHECK (policy_hash ~ '^[a-f0-9]{64}$'),
  cohort            jsonb NOT NULL,
  seed              bigint NOT NULL,
  sample_size       integer NOT NULL CHECK (sample_size > 0),
  defects           integer CHECK (defects >= 0),
  upper_bound       numeric(6,5),
  decision          text NOT NULL CHECK (decision IN ('pending','pass','fail','insufficient')),
  decided_by        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  decided_at        timestamptz
);

CREATE TABLE budget_events (
  id            bigserial PRIMARY KEY,
  campaign_id   text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  operation_key text NOT NULL,
  kind          text NOT NULL CHECK (kind IN ('reserve','settle','release','adjust')),
  amount_micros bigint NOT NULL CHECK (amount_micros >= 0),
  note          text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT budget_operation_uq UNIQUE (campaign_id, operation_key, kind)
);

CREATE TABLE provider_limits (
  id              text PRIMARY KEY,
  provider_profile_id text NOT NULL,
  model_id        text NOT NULL,
  operation       text NOT NULL CHECK (operation IN ('submit','query','download','vision')),
  requests_per_minute integer CHECK (requests_per_minute > 0),
  images_per_minute   integer CHECK (images_per_minute > 0),
  max_concurrency     integer CHECK (max_concurrency > 0),
  cooldown_until  timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider_profile_id, model_id, operation)
);

CREATE TABLE provider_slots (
  id             text PRIMARY KEY,
  provider_profile_id text NOT NULL,
  attempt_id     text NOT NULL REFERENCES attempts(id) ON DELETE RESTRICT,
  kind           text NOT NULL CHECK (kind IN ('in_flight','running','unknown')),
  acquired_at    timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz,
  UNIQUE (attempt_id)
);

CREATE INDEX provider_slots_profile_idx ON provider_slots (provider_profile_id, kind);

CREATE TABLE jobs (
  id            text PRIMARY KEY,
  kind          text NOT NULL CHECK (kind IN ('source.inspect','source.analyze','prompt.plan','image.submit','image.poll','image.download','quality.basic','quality.semantic','dataset.export')),
  entity_id     text NOT NULL,
  dedup_key     char(64) NOT NULL CHECK (dedup_key ~ '^[a-f0-9]{64}$'),
  state         text NOT NULL CHECK (state IN ('pending','leased','done','failed','retry_wait','dead')),
  available_at  timestamptz NOT NULL DEFAULT now(),
  lease_owner   text,
  lease_until   timestamptz,
  fence         bigint NOT NULL DEFAULT 0,
  attempts      integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  error_class   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT jobs_dedup_uq UNIQUE (dedup_key)
);

CREATE INDEX jobs_due_idx ON jobs (available_at, id) WHERE state IN ('pending','retry_wait');
CREATE INDEX jobs_kind_state_idx ON jobs (kind, state);

CREATE TABLE outbox_events (
  id            bigserial PRIMARY KEY,
  job_id        text NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
  payload       jsonb NOT NULL,
  published_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX outbox_unpublished_idx ON outbox_events (id) WHERE published_at IS NULL;

CREATE TABLE exports (
  id            text PRIMARY KEY,
  campaign_id   text NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  policy_hash   char(64) NOT NULL CHECK (policy_hash ~ '^[a-f0-9]{64}$'),
  status        text NOT NULL CHECK (status IN ('frozen','exporting','completed','failed','revoked')),
  sample_count  integer NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  manifest_sha256 char(64),
  created_at    timestamptz NOT NULL DEFAULT now(),
  completed_at  timestamptz
);

CREATE TABLE export_items (
  export_id          text NOT NULL REFERENCES exports(id) ON DELETE RESTRICT,
  shard_index        integer NOT NULL CHECK (shard_index >= 0),
  artifact_id        text NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  artifact_revision  bigint NOT NULL,
  review_id          text NOT NULL REFERENCES reviews(id) ON DELETE RESTRICT,
  policy_id          text NOT NULL REFERENCES policy_versions(id) ON DELETE RESTRICT,
  PRIMARY KEY (export_id, artifact_id),
  UNIQUE (export_id, shard_index, artifact_id)
);

CREATE INDEX export_items_shard_idx ON export_items (export_id, shard_index, artifact_id);

-- 审计只追加；payload 必须已脱敏，不含密钥、认证头或图片 base64。
CREATE TABLE audit_events (
  id          bigserial PRIMARY KEY,
  actor_id    text NOT NULL,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   text NOT NULL,
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_events_entity_idx ON audit_events (entity_type, entity_id, created_at DESC);
