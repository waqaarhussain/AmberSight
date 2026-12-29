CREATE TABLE archive_oneoff_test (
  owner_id TEXT PRIMARY KEY NOT NULL,
  job_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  status TEXT NOT NULL,
  result_json TEXT,
  updated_at INTEGER NOT NULL
);
