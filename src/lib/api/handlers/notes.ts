import { z } from "zod";
import {
  createNotes,
  deleteNotes,
  getNote,
  listNotes,
  orderTodos,
  updateNote,
  updateNotes,
} from "../../notes";
import {
  bulkIdsInput,
  memoPatchBatch,
  memoPatchInput,
  noteCreateRequest,
  noteOrderInput,
  notePatchBatch,
  notePatchInput,
  noteQuery,
  uuid,
} from "../../validation";
import { endpoint } from "../endpoint";

/** List, create, read, change and delete for one note menu. The kind comes from the path. */
function menu(kind: "todo" | "reminder" | "memo", noun: string, name: string, note: string) {
  const path = `/api/v1/${kind}s`;
  // Only memos take archived / if_archive_version, and ?archived in the list.
  const memo = kind === "memo";
  const query = noteQuery.extend({
    status: noteQuery.shape.status.describe(
      memo ? "Memos are never done; default all." : "Default open.",
    ),
    // listNotes checks this one, with messages of its own.
    ...(memo
      ? {
          archived: z
            .string()
            .optional()
            .meta({
              enum: ["exclude", "only", "all"],
              default: "exclude",
              description:
                "Omit for active memos. Use only for archived memos in archive order, newest first, or all for both in edit order, newest first.",
            }),
        }
      : {}),
  });
  return [
    endpoint({
      method: "GET",
      path,
      id: `list${name}s`,
      summary: `List ${noun}s (?status=open|done|all). ${note}`,
      auth: "agent-or-owner",
      response: "NoteList",
      query,
      // The other kinds refuse archived, so it is passed on even where it is not declared.
      handler: ({ actor, query, request }) =>
        listNotes(actor, kind, query, request.nextUrl.searchParams.get("archived")),
    }),
    // One item or a list; a list is applied all together or not at all.
    endpoint({
      method: "POST",
      path,
      id: `create${name}`,
      summary: `Add a ${noun}, or send a list of up to 100 to add them together (all or nothing). ${note}`,
      auth: "agent-or-owner",
      response: "NoteOrNotes",
      status: 201,
      input: noteCreateRequest,
      async handler({ actor, input }) {
        const many = Array.isArray(input);
        const rows = await createNotes(actor, kind, many ? input : [input], many);
        return { data: many ? rows : rows[0] };
      },
    }),
    endpoint({
      method: "PATCH",
      path,
      id: `update${name}s`,
      summary: `Change up to 100 ${noun}s together: a list of {id, version?, …changes}. All or nothing`,
      auth: "agent-or-owner",
      response: "NoteBatch",
      input: memo ? memoPatchBatch : notePatchBatch,
      handler: async ({ actor, input }) => ({ data: await updateNotes(actor, kind, input, true) }),
    }),
    endpoint({
      method: "DELETE",
      path,
      id: `delete${name}s`,
      summary: `Delete up to 200 ${noun}s: {"ids": [...]}. All or nothing`,
      auth: "agent-or-owner",
      response: "BulkDeletion",
      input: bulkIdsInput,
      handler: async ({ actor, input }) => ({ data: await deleteNotes(actor, kind, input.ids) }),
    }),
    endpoint({
      method: "GET",
      path: `${path}/{id}`,
      id: `get${name}`,
      summary: `Read one ${noun}`,
      auth: "agent-or-owner",
      response: "Note",
      params: { id: uuid },
      handler: ({ actor, params }) => getNote(actor, params.id, kind),
    }),
    endpoint({
      method: "PATCH",
      path: `${path}/{id}`,
      id: `update${name}`,
      summary: `Change a ${noun}; send the version you read to reject edits made in between`,
      auth: "agent-or-owner",
      response: "Note",
      params: { id: uuid },
      input: memo ? memoPatchInput : notePatchInput,
      handler: ({ actor, params, input }) => updateNote(actor, params.id, input, kind),
    }),
    endpoint({
      method: "DELETE",
      path: `${path}/{id}`,
      id: `delete${name}`,
      summary: `Delete a ${noun}`,
      auth: "agent-or-owner",
      response: "NoteDeletion",
      params: { id: uuid },
      async handler({ actor, params }) {
        await deleteNotes(actor, kind, [params.id]);
        return { data: { deleted: true } };
      },
    }),
  ];
}

export const noteEndpoints = [
  ...menu(
    "todo",
    "to-do",
    "Todo",
    "Manual order (new ones on top; position sets another place). PATCH also takes move: before/after another to-do, top or bottom.",
  ),
  endpoint({
    method: "PUT",
    path: "/api/v1/todos/order",
    id: "orderTodos",
    summary:
      'Reorder to-dos: {"ids": [...]} in the new order. They take the places they already hold; others stay put',
    auth: "agent-or-owner",
    response: "NoteBatch",
    input: noteOrderInput,
    handler: async ({ actor, input }) => ({ data: await orderTodos(actor, input.ids) }),
  }),
  ...menu(
    "reminder",
    "reminder",
    "Reminder",
    "Soonest first. due_at is required; Relay sends no notification.",
  ),
  ...menu(
    "memo",
    "memo",
    "Memo",
    "Most recently changed first; archived memos are left out unless ?archived=only (most recently archived first) or all. Memos have no due_at or done, and hold up to 10 files (file_ids; PATCH add_file_ids / remove_file_ids). PATCH also takes archived (shared archive/restore; alone it keeps version and updated_at) and if_archive_version (409 archive_conflict if it changed).",
  ),
];
