// Adapted from listmonk internal/core/roles.go, internal/auth/models.go and queries/roles.sql at 6fcd95f.
import type { Database } from "bun:sqlite";
import { prepareNamedQueries } from "@/db/queries";
import { writeTransaction } from "@/db/transaction";
import type { ListReferences } from "@/lists/references";
import sql from "@/roles/queries.sql" with { type: "text" };

export const permissions = [
  "lists:get_all",
  "lists:manage_all",
  "subscribers:get",
  "subscribers:get_all",
  "subscribers:manage",
  "subscribers:import",
  "subscribers:sql_query",
  "tx:send",
  "campaigns:get",
  "campaigns:get_all",
  "campaigns:get_analytics",
  "campaigns:manage",
  "campaigns:manage_all",
  "campaigns:send",
  "bounces:get",
  "bounces:manage",
  "webhooks:post_bounce",
  "media:get",
  "media:manage",
  "templates:get",
  "templates:manage",
  "users:get",
  "users:manage",
  "roles:get",
  "roles:manage",
  "settings:get",
  "settings:manage",
  "settings:maintain",
  "inbox:get",
  "inbox:send",
  "inbox:manage",
] as const;

interface RoleRow {
  id: bigint;
  type: string;
  name: string | null;
  permissions: string;
  parent_id: bigint | null;
  list_id: bigint | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface UserRole {
  id: bigint;
  name: string;
  permissions: Array<string>;
}

export class RoleChildError extends Error {}

function decoded(value: RoleRow): Array<string> {
  const result: unknown = JSON.parse(value.permissions);
  if (!Array.isArray(result) || result.some((entry) => typeof entry !== "string")) {
    throw new Error("Invalid role permissions");
  }
  return result as Array<string>;
}
function isPrimordial(value: RoleRow): boolean {
  const actual = decoded(value);
  return (
    value.type === "user" &&
    value.parent_id === null &&
    value.list_id === null &&
    value.name === "Super Admin" &&
    actual.length === permissions.length &&
    permissions.every((permission) => actual.includes(permission))
  );
}
export function createRoles(db: Database, lists: ListReferences) {
  const queries = prepareNamedQueries(db, [{ name: "roles", sql }]);
  const raw = (id: bigint): RoleRow | null => queries.get("get-role").get(id) as RoleRow | null;
  function role(id: bigint, type: "user" | "list"): RoleRow | null {
    const value = raw(id);
    if (!value || value.type !== type || value.parent_id !== null) {
      return null;
    }
    if (id === 1n && !isPrimordial(value)) {
      return null;
    }
    return value;
  }
  return {
    primordial(now: string): bigint {
      const existing = raw(1n);
      if (existing) {
        if (!isPrimordial(existing)) {
          throw new Error("Cannot bootstrap: primordial role has unexpected contents");
        }
        return 1n;
      }
      const count = (queries.get("role-count").get() as { count: bigint }).count;
      if (count !== 0n) {
        throw new Error("Cannot bootstrap: unexpected existing roles");
      }
      const inserted = queries
        .get("create-primordial-role")
        .get(JSON.stringify(permissions), now, now) as { id: bigint };
      if (inserted.id !== 1n) {
        throw new Error("Cannot bootstrap: primordial role identity is unavailable");
      }
      return inserted.id;
    },
    userRole(id: bigint): UserRole | null {
      const value = role(id, "user");
      return value ? { id: value.id, name: value.name ?? "", permissions: decoded(value) } : null;
    },
    createUserRole(name: string, granted: ReadonlyArray<string>, now: string): bigint {
      const row = queries.get("create-user-role").get(name, JSON.stringify(granted), now, now) as {
        id: bigint;
      };
      return row.id;
    },
    createListRole(name: string, now: string): bigint {
      const row = queries.get("create-list-role").get(name, now, now) as { id: bigint };
      return row.id;
    },
    exists(id: bigint): boolean {
      return raw(id) !== null;
    },
    hasRole(id: bigint, type: "user" | "list"): boolean {
      return role(id, type) !== null;
    },
    listRole(id: bigint, forList = false) {
      const value = role(id, "list");
      if (!value) {
        return null;
      }
      const children = queries.get("list-role-children").all(id) as Array<RoleRow>;
      const entries = children.map((item) => ({
        id: item.list_id ?? 0n,
        name: item.list_id === null ? "" : (lists.name(item.list_id) ?? ""),
        permissions: decoded(item),
      }));
      if (forList && entries.length === 0) {
        entries.push({
          id: value.list_id ?? 0n,
          name: value.list_id === null ? "" : (lists.name(value.list_id) ?? ""),
          permissions: decoded(value),
        });
      }
      return {
        id: value.id,
        name: value.name ?? "",
        lists: entries.length ? entries : null,
      };
    },
    all(type: "user" | "list", search: string, orderBy: string, order: string) {
      const rows = queries.get("all-top-roles").all(type) as Array<RoleRow>;
      const needle = search
        .trim()
        .replaceAll(/[\t\n\v\f\r ]+/g, " ")
        .toLowerCase();
      const field = ["name", "created_at", "updated_at"].includes(orderBy)
        ? (orderBy as "name" | "created_at" | "updated_at")
        : "created_at";
      // B80: order takes any case (a deliberate difference from upstream's ASC).
      const direction = order === "" || order.toLowerCase() === "asc" ? 1 : -1;
      return rows
        .filter((r) => (r.name ?? "").toLowerCase().includes(needle))
        .sort(
          (a, b) =>
            direction *
            ((String(a[field] ?? "") < String(b[field] ?? "")
              ? -1
              : String(a[field] ?? "") > String(b[field] ?? "")
                ? 1
                : 0) || Number(a.id - b.id)),
        )
        .map((r) => ({
          id: Number(r.id),
          created_at: r.created_at,
          updated_at: r.updated_at,
          ...(type === "user"
            ? { type: r.type, name: r.name, permissions: decoded(r), lists: null }
            : {
                name: r.name,
                lists: (queries.get("list-role-children").all(r.id) as Array<RoleRow>).map(
                  (child) => ({
                    id: Number(child.list_id),
                    name: child.list_id === null ? "" : lists.name(child.list_id),
                    permissions: decoded(child),
                  }),
                ),
              }),
        }));
    },
    mutate(
      type: "user" | "list",
      id: bigint | null,
      name: string,
      granted: Array<string>,
      children: Array<{ id: bigint; permissions: Array<string> }>,
      now: string,
    ) {
      return writeTransaction(db, () => {
        if (id !== null && (id === 1n || !role(id, type))) {
          return null;
        }
        const result =
          id === null
            ? (queries
                .get(type === "user" ? "create-user-role" : "create-list-role")
                .get(
                  ...(type === "user"
                    ? [name, JSON.stringify(granted), now, now]
                    : [name, now, now]),
                ) as { id: bigint })
            : (queries.get("update-top-role").get(name, JSON.stringify(granted), now, id, type) as {
                id: bigint;
              });
        if (type === "list") {
          queries.get("delete-children").run(result.id);
          try {
            for (const child of children) {
              if (child.permissions.length) {
                if (!lists.name(child.id)) {
                  throw new Error("Invalid list reference");
                }
                queries
                  .get("insert-child")
                  .run(result.id, child.id, JSON.stringify(child.permissions));
              }
            }
          } catch {
            throw new RoleChildError();
          }
        }
        return result.id;
      });
    },
    remove(id: bigint, assigned: (id: bigint) => boolean): "invalid" | "assigned" | "ok" {
      return writeTransaction(db, () => {
        if (id === 1n) {
          return "invalid";
        }
        if (assigned(id)) {
          return "assigned";
        }
        queries.get("delete-role").run(id);
        return "ok";
      });
    },
    listScope(role: UserRole, listRoleId: bigint | null, permission: "list:get" | "list:manage") {
      if (
        role.id === 1n ||
        role.permissions.includes(permission === "list:get" ? "lists:get_all" : "lists:manage_all")
      ) {
        return { all: true, ids: [] as Array<bigint> };
      }
      const entries = listRoleId === null ? null : this.listRole(listRoleId);
      return {
        all: false,
        ids: (entries?.lists ?? [])
          .filter((entry) => entry.permissions.includes(permission))
          .map((entry) => entry.id),
      };
    },
    canList(
      role: UserRole,
      listRoleId: bigint | null,
      permission: "list:get" | "list:manage",
      ids: Array<bigint>,
    ): boolean {
      if (
        role.id === 1n ||
        role.permissions.includes(permission === "list:get" ? "lists:get_all" : "lists:manage_all")
      ) {
        return true;
      }
      const entries = listRoleId === null ? null : this.listRole(listRoleId);
      return ids.every(
        (id) =>
          id <= 0n ||
          !!entries?.lists?.some(
            (entry) => entry.id === id && entry.permissions.includes(permission),
          ),
      );
    },
    can(role: UserRole, permission: string): boolean {
      return role.id === 1n || role.permissions.includes(permission);
    },
    close: () => queries.close(),
  };
}

export type Roles = ReturnType<typeof createRoles>;
