import "server-only";
import { checked } from "./security";
import type { PageQuery } from "./validation";

type ListQuery<Row> = PromiseLike<{ data: Row[] | null; error: unknown }> & {
  order(column: string, options: { ascending: boolean }): ListQuery<Row>;
  limit(count: number): ListQuery<Row>;
  or(filters: string): ListQuery<Row>;
};
/** One page of a list, newest first, and the cursor of the page after it. */
export async function newestFirst<Row extends { created_at: string; id: string }>(
  list: ListQuery<Row>,
  { limit, cursor }: PageQuery,
) {
  let query = list
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);
  if (cursor)
    query = query.or(
      `created_at.lt.${cursor.at},and(created_at.eq.${cursor.at},id.lt.${cursor.id})`,
    );
  return pageOf(checked(await query)!, limit);
}
/** The page in rows that were read one past its end, and the cursor of the next. */
export function pageOf<Row extends { created_at: string; id: string }>(rows: Row[], limit: number) {
  const last = rows[limit - 1];
  return {
    data: rows.slice(0, limit),
    next_cursor:
      rows.length > limit
        ? Buffer.from(JSON.stringify({ at: last.created_at, id: last.id })).toString("base64url")
        : null,
  };
}
