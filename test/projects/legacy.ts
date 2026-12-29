// Test-only registry for clients and upgrade cases that exercise an existing instance-host project.
import { registerProjects } from "@/test/projects/fixture";
import { defaults } from "@/settings/defaults";

export function registerLegacyPrimary(dataDir: string): void {
  registerProjects(dataDir, [
    { slug: "main", name: defaults["app.site_name"], hostname: "127.0.0.1", primary: true },
  ]);
}
