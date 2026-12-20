-- Project memory: notes every chat in the project reads (problems solved, causes, solutions).
-- Claude drafts an entry on a reply once a fix is confirmed (messages.memory_draft, JSON text);
-- a person saves it into projects.memory or sets it aside. Anyone who can use the project can
-- also edit the memory by hand.
ALTER TABLE projects ADD COLUMN memory TEXT NULL;
ALTER TABLE projects ADD COLUMN memory_updated_epoch BIGINT NULL;
ALTER TABLE projects ADD COLUMN memory_updated_by INTEGER NULL;

ALTER TABLE messages ADD COLUMN memory_draft TEXT NULL;
ALTER TABLE messages ADD COLUMN memory_state VARCHAR(10) NULL;   -- draft | saved | dismissed
