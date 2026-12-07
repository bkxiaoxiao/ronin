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
