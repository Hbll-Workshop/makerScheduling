-- Shared projects for the hosted site. `data` is the same JSON the app keeps in localStorage.
-- `version` goes up by one on every save or delete; a save names the version it started from and
-- is refused if another computer saved in between.
CREATE TABLE projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  data       TEXT NOT NULL,
  version    INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  deleted    INTEGER NOT NULL DEFAULT 0
);
