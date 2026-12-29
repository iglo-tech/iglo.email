-- Registry slugs and creation timestamps can both repeat after a delete.
CREATE TABLE IF NOT EXISTS domain_projects (
  slug TEXT PRIMARY KEY NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
  id TEXT NOT NULL UNIQUE DEFAULT (lower(hex(randomblob(16))))
);
CREATE TABLE IF NOT EXISTS domain_mappings (
  domain TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES domain_projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS domain_mappings_project ON domain_mappings(project_id);
CREATE TABLE IF NOT EXISTS domain_revision (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  revision INTEGER NOT NULL
);
INSERT INTO domain_revision VALUES (1, 0) ON CONFLICT DO NOTHING;

CREATE TRIGGER IF NOT EXISTS domain_project_created AFTER INSERT ON projects
WHEN NEW.is_primary = 0 BEGIN
  INSERT INTO domain_projects(slug) VALUES (NEW.slug);
END;
CREATE TRIGGER IF NOT EXISTS domain_project_added AFTER INSERT ON domain_projects BEGIN
  UPDATE domain_revision SET revision = revision + 1;
END;
CREATE TRIGGER IF NOT EXISTS domain_project_removed AFTER DELETE ON domain_projects BEGIN
  UPDATE domain_revision SET revision = revision + 1;
END;

INSERT INTO domain_projects(slug) SELECT slug FROM projects WHERE is_primary = 0
ON CONFLICT(slug) DO NOTHING;
