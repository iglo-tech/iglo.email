// The one change a migration makes to stored instance settings, for the checks that compare the
// settings of an older generation with its migrated copy.
import { Database } from "bun:sqlite";
import { instanceMigrations } from "@/db/migrations";

const BRAND_DOMAINS = 18;
const BRANDS = "inbox.filter.brands";

export interface StoredSetting {
  readonly key: string;
  readonly value: string;
}

/** Instance settings stored at schema `version` as the migrations since then leave them. */
export function migratedSettings<T extends StoredSetting>(
  settings: ReadonlyArray<T>,
  version: number,
): Array<T> {
  const brands = settings.find(({ key }) => key === BRANDS);
  const migration = instanceMigrations.find((step) => step.version === BRAND_DOMAINS);
  if (version >= BRAND_DOMAINS || !brands || !migration) {
    return [...settings];
  }
  const db = new Database(":memory:");
  try {
    db.run("CREATE TABLE settings(key TEXT, value TEXT)");
    db.run("INSERT INTO settings VALUES(?,?)", [BRANDS, brands.value]);
    db.run(migration.sql);
    const value = db.query<{ value: string }, []>("SELECT value FROM settings").get()?.value;
    return settings.map((setting) =>
      setting === brands ? { ...setting, value: value ?? setting.value } : setting,
    );
  } finally {
    db.close();
  }
}
