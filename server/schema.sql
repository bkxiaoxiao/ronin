CREATE TABLE IF NOT EXISTS athletes (
  id text PRIMARY KEY, name text NOT NULL, token_hash text UNIQUE NOT NULL,
  enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS exercises (
  id text PRIMARY KEY, name text NOT NULL, equipment text NOT NULL DEFAULT '',
  unit text NOT NULL CHECK (unit IN ('reps','seconds')), enabled boolean NOT NULL DEFAULT true
);
INSERT INTO exercises(id,name,equipment,unit) VALUES
 ('pushup','俯卧撑','','reps'), ('pullup','引体向上','单杠','reps'),
 ('squat','深蹲','','reps'), ('situp','仰卧起坐','','reps'),
 ('jumpingjack','开合跳','','reps'), ('plank','平板支撑','','seconds')
ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS settings (
  id int PRIMARY KEY CHECK (id=1), daily_goal int NOT NULL CHECK (daily_goal BETWEEN 1 AND 1000),
  announcement text NOT NULL DEFAULT ''
);
INSERT INTO settings(id,daily_goal) VALUES (1,60) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS workouts (
  id text PRIMARY KEY, athlete_id text NOT NULL REFERENCES athletes(id),
  exercise_id text NOT NULL REFERENCES exercises(id), score int NOT NULL CHECK (score BETWEEN 1 AND 1000),
  duration int NOT NULL CHECK (duration BETWEEN 1 AND 7200),
  xp int NOT NULL CHECK (xp>=0), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS workouts_athlete_recent ON workouts(athlete_id,created_at DESC);
CREATE TABLE IF NOT EXISTS challenges (
  code text PRIMARY KEY, host_workout text NOT NULL UNIQUE REFERENCES workouts(id),
  guest_workout text UNIQUE REFERENCES workouts(id),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE challenges ADD COLUMN IF NOT EXISTS target_id text REFERENCES athletes(id);
CREATE INDEX IF NOT EXISTS challenges_target_recent ON challenges(target_id,created_at DESC);
CREATE INDEX IF NOT EXISTS workouts_exercise_recent ON workouts(exercise_id,created_at DESC);
CREATE TABLE IF NOT EXISTS nearby_athletes (
  athlete_id text PRIMARY KEY REFERENCES athletes(id), latitude double precision NOT NULL,
  longitude double precision NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE workouts ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual' CHECK (source IN ('camera','manual'));
ALTER TABLE athletes ADD COLUMN IF NOT EXISTS friend_code text CHECK (friend_code ~ '^[A-Z]{2}[0-9]{6}$');
CREATE UNIQUE INDEX IF NOT EXISTS athletes_friend_code_unique ON athletes(friend_code);
ALTER TABLE challenges ADD COLUMN IF NOT EXISTS share_code text CHECK (share_code ~ '^[A-Z]{2}[0-9]{6}$');
CREATE UNIQUE INDEX IF NOT EXISTS challenges_share_code_unique ON challenges(share_code);
ALTER TABLE athletes ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE athletes ADD COLUMN IF NOT EXISTS username text;
ALTER TABLE athletes ADD COLUMN IF NOT EXISTS password_hash text;
ALTER TABLE athletes ADD COLUMN IF NOT EXISTS email_verified_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS athletes_email_unique ON athletes(lower(email)) WHERE email IS NOT NULL;

WITH legacy_names AS (
  SELECT id, lower(btrim(name)) candidate,
    row_number() OVER (PARTITION BY lower(btrim(name)) ORDER BY created_at, id) AS position
  FROM athletes WHERE username IS NULL
)
UPDATE athletes AS athlete SET username = CASE
  WHEN legacy.position=1 AND left(legacy.candidate,1)<>'~' AND NOT EXISTS (
    SELECT 1 FROM athletes taken WHERE lower(taken.username)=legacy.candidate
  ) THEN legacy.candidate
  ELSE '~' || athlete.id END
FROM legacy_names legacy WHERE athlete.id=legacy.id;
ALTER TABLE athletes ALTER COLUMN username SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS athletes_username_unique ON athletes(lower(username));

ALTER TABLE settings ADD COLUMN IF NOT EXISTS email_verification_required boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS athlete_sessions (
  token_hash text PRIMARY KEY, athlete_id text NOT NULL REFERENCES athletes(id),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '90 days'
);
CREATE INDEX IF NOT EXISTS athlete_sessions_expiration ON athlete_sessions(expires_at);
CREATE TABLE IF NOT EXISTS email_verification_codes (
  email text PRIMARY KEY, digest text NOT NULL, sent_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS auth_limits (
  key text NOT NULL, window_start bigint NOT NULL, attempts integer NOT NULL,
  PRIMARY KEY (key, window_start)
);
CREATE INDEX IF NOT EXISTS auth_limits_window ON auth_limits(window_start);
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS pose_tolerance smallint NOT NULL DEFAULT 0 CHECK (pose_tolerance BETWEEN -5 AND 5);
ALTER TABLE workouts ADD COLUMN IF NOT EXISTS pose_tolerance smallint NOT NULL DEFAULT 0 CHECK (pose_tolerance BETWEEN -5 AND 5);
