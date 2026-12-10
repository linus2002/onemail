"use client";
/** Long admin lists: client-side paging (50 rows a page) and a horizontally scrollable table wrapper for phones. */
import { useState } from "react";
import { t } from "../i18n";

export const PAGE_SIZE = 50;

/**
 * One page of `list`. `key` describes the current filter: when it changes, paging starts again at page 1.
 * Returns the rows to show and a pager to render under the table (nothing when everything fits on one page).
 */
export function usePaged<T>(list: T[], key: string, size = PAGE_SIZE) {
  const [st, setSt] = useState({ page: 0, key });
  const pages = Math.max(1, Math.ceil(list.length / size));
  const page = Math.min(st.key === key ? st.page : 0, pages - 1);
  const from = page * size;
  const go = (p: number) => setSt({ page: p, key });
  const pager = pages <= 1 ? null : (
    <div className="row admin-pager" role="navigation" aria-label={t("Pages")}>
      <span className="muted">{t("{from}–{to} of {n}", { from: from + 1, to: Math.min(from + size, list.length), n: list.length })}</span>
      <button type="button" className="btn" disabled={page === 0} onClick={() => go(page - 1)}>{t("Previous")}</button>
      <button type="button" className="btn" disabled={page >= pages - 1} onClick={() => go(page + 1)}>{t("Next")}</button>
    </div>
  );
  return { rows: list.slice(from, from + size), pager };
}

/** Lets a wide table scroll sideways inside the page instead of stretching it (phones, narrow windows). */
export function TableScroll({ children }: { children: React.ReactNode }) {
  return <div className="table-scroll" tabIndex={0}>{children}</div>;
}
