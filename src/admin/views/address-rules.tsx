// Native (B186, D206): the instance's address rules, shown in every project (a rule applies to all
// of them), and a one-address check. address-rules.js reads the rows from /api/address-rules, so a
// value or note only reaches the page as text.
import { Icon } from "@/admin/layout/icon";
import type { AdminView } from "@/admin/page";
import { Alert, Breadcrumbs, EmptyRow } from "@/admin/views/parts";

export const addressRulesView: AdminView = ({ context, can }) => {
  const t = context.app.i18n;
  const canManage = can("address_rules:manage");
  const canValidate = can("addresses:validate");
  return {
    title: "Address rules",
    pageId: "subscribers.address-rules",
    script: "address-rules",
    translationKeys: [],
    body: (
      <>
        <Breadcrumbs
          parent={t.T("globals.terms.subscribers")}
          href={can("subscribers:get", "subscribers:get_all") ? "/_/admin/subscribers" : null}
          current="Address rules"
        />
        <section class="address-rules" x-data="addressRulesView">
          <header class="page-header">
            <div class="hstack">
              <h1 class="page-title">
                Address rules{" "}
                <span x-text="'(' + (page.total != null ? page.total : '-') + ')'"></span>
              </h1>
            </div>
            <p class="text-light">
              Blocked addresses and domains get no mail from any project of this instance and cannot
              subscribe to any. An allowed domain skips the disposable and DNS checks; an allowed
              address skips every check but its syntax. A domain rule covers its subdomains.
            </p>
          </header>
          <Alert name="error" />
          {canManage ? (
            <form
              class="card hstack gap-1"
              data-testid="rule-form"
              {...{ "x-on:submit.prevent": "onAdd" }}
            >
              <label data-field="">
                Address or domain
                <input
                  type="text"
                  name="value"
                  required
                  maxlength={320}
                  placeholder="someone@example.com or example.com"
                  x-model="form.value"
                />
              </label>
              <label data-field="">
                Action
                <select name="action" x-model="form.action">
                  <option value="block">Block</option>
                  <option value="allow">Allow</option>
                </select>
              </label>
              <label data-field="">
                Note
                <input type="text" name="note" maxlength={1000} x-model="form.note" />
              </label>
              <button type="submit" x-bind:disabled="isLoading('rules')">
                <Icon name="plus" /> Add
              </button>
            </form>
          ) : null}
          {canValidate ? (
            <form class="card" data-testid="check-form" {...{ "x-on:submit.prevent": "onCheck" }}>
              <div class="hstack gap-1">
                <label data-field="">
                  Check an address
                  <input
                    type="text"
                    name="email"
                    maxlength={1000}
                    placeholder="someone@example.com"
                    x-model="check.email"
                  />
                </label>
                <button type="submit" class="outline" x-bind:disabled="isLoading('validate')">
                  Check
                </button>
              </div>
              <template x-if="check.verdict">
                <div data-testid="verdict">
                  <strong x-text="verdictText()"></strong>
                  <p class="text-light" x-text="checksText()"></p>
                </div>
              </template>
            </form>
          ) : null}
          <div class="card page-content has-table">
            <div class="table-wrapper" x-bind:aria-busy="loading || isLoading('rules')">
              <table>
                <thead>
                  <tr>
                    <th>Address or domain</th>
                    <th>Action</th>
                    <th>Note</th>
                    <th>{t.T("globals.fields.createdAt")}</th>
                    <th class="align-right"></th>
                  </tr>
                </thead>
                <tbody>
                  <template x-for="r in rules" x-bind:key="r.id">
                    <tr data-testid="rule-row" x-bind:data-id="r.id">
                      <td>
                        <span x-text="r.value"></span>{" "}
                        <span class="text-light" x-text="'(' + r.kind + ')'"></span>
                      </td>
                      <td>
                        <span class="badge" x-bind:class="actionClass(r.action)">
                          <span class="dot">●</span> <span x-text="r.action"></span>
                        </span>
                      </td>
                      <td class="text-light" x-text="r.note"></td>
                      <td class="date-stack" x-text="niceDate(r.created_at)"></td>
                      <td class="actions align-right">
                        {canManage ? (
                          <button
                            type="button"
                            class="ghost icon"
                            data-variant="danger"
                            data-testid="btn-delete"
                            aria-label={t.T("globals.buttons.delete")}
                            x-bind:disabled="isLoading('rules')"
                            {...{ "x-on:click.prevent": "onDelete(r.id, r.value)" }}
                          >
                            <Icon name="trash-2" />
                          </button>
                        ) : null}
                      </td>
                    </tr>
                  </template>
                  <EmptyRow when="!loading && !error && !rules.length" colspan={5} t={t} />
                </tbody>
              </table>
              <nav class="pagination" aria-label="Pagination" x-show="pages.length > 1">
                <template x-for="p in pages" x-bind:key="p.key">
                  <a
                    x-bind:href="p.href"
                    x-bind:class="{ 'pg-selected': p.current }"
                    x-bind:aria-current="p.current ? 'page' : null"
                    x-text="p.label"
                  ></a>
                </template>
              </nav>
            </div>
          </div>
        </section>
      </>
    ),
  };
};
