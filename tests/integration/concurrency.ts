import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { checker, createOwner, data, localSupabase, removeOwner, reportFailure } from "./helpers";

// Many calls that change the same notes and files at once, in random order: they may refuse
// each other (404, 409), but none may end in a deadlock. Calls the database functions the
// app uses directly, past its request limits.
const local = localSupabase();
const { client } = local;
const { ok, count } = checker();
let stage = "start",
  ownerId = "";

try {
  ownerId = (await createOwner(local, "concurrency")).id;
  const shuffle = <T>(list: T[]) =>
    list
      .map((item) => ({ item, at: Math.random() }))
      .sort((a, b) => a.at - b.at)
      .map(({ item }) => item);
  const insertTodos = async (length: number, author: object = { author_owner_id: ownerId }) =>
    data(
      await client
        .from("notes")
        .insert(
          Array.from({ length }, (_, i) => ({
            owner_id: ownerId,
            kind: "todo",
            title: `${i}`,
            position: i + 1,
            ...author,
          })),
        )
        .select("id"),
    ).map((row) => row.id as string);
  const codes: Record<string, number> = {};
  /** Counts how a call ended. The app answers a code it does not know, such as a deadlock's, with 503. */
  const tally = async (call: PromiseLike<{ error: { code?: string } | null }>) => {
    const code = (await call).error?.code ?? "done";
    codes[code] = (codes[code] ?? 0) + 1;
  };
  const actor = { p_owner_id: ownerId, p_owner: ownerId, p_agent: null };
  const edit = async (ids: string[]) => {
    const rows = data(await client.from("notes").select("id,version").in("id", ids));
    await tally(
      client.rpc("notes_update_batch", {
        ...actor,
        p_kind: "todo",
        p_items: shuffle(rows).map((row) => ({ ...row, title: "edited", body: "" })),
      }),
    );
  };
  const reorder = (ids: string[]) =>
    tally(client.rpc("notes_order_todos", { p_ids: shuffle(ids), p_owner_id: ownerId }));
  const remove = (ids: string[]) =>
    tally(
      client.rpc("notes_delete_batch", {
        p_kind: "todo",
        p_ids: shuffle(ids),
        p_owner_id: ownerId,
      }),
    );
  const repeat = (times: number, job: () => Promise<unknown>) =>
    (async () => {
      for (let i = 0; i < times; i++) await job();
    })();
  const outcomes = () => {
    const seen = Object.keys(codes);
    for (const code of seen) delete codes[code];
    return seen.filter((code) => !["done", "RL404", "RL409"].includes(code));
  };
  stage = "reorder and edit";
  const todos = await insertTodos(60);
  await Promise.all([
    ...Array.from({ length: 4 }, () => repeat(24, () => reorder(todos))),
    ...Array.from({ length: 6 }, () => repeat(24, () => edit(shuffle(todos).slice(0, 20)))),
  ]);
  assert.deepEqual(outcomes(), []);
  ok(true, "240 reorders and edits of the same to-dos at once never deadlock");
  stage = "delete";
  await Promise.all(
    Array.from({ length: 4 }, (_, i) =>
      repeat(4, async () => {
        const agent = data(
          await client
            .from("agents")
            .insert({
              owner_id: ownerId,
              handle: `d${i}${randomUUID().slice(0, 8)}`,
              display_name: "Gone",
            })
            .select("id"),
        )[0].id as string;
        const [mine, theirs] = [
          await insertTodos(20),
          await insertTodos(40, { author_agent_id: agent }),
        ];
        await Promise.all([
          remove(mine),
          remove(mine),
          reorder(mine),
          edit(mine),
          edit(theirs),
          edit(theirs),
          tally(client.rpc("delete_owner_agent", { p_owner_id: ownerId, p_agent: agent })),
        ]);
      }),
    ),
  );
  assert.deepEqual(outcomes(), []);
  ok(true, "nor do deleting to-dos or the agent that wrote them");
  stage = "attach";
  const attach = async () => {
    const files = Array.from({ length: 16 }, () => randomUUID());
    for (const id of files)
      assert.ok(
        !(
          await client.from("files").insert({
            id,
            owner_id: ownerId,
            uploader_owner_id: ownerId,
            name: "f",
            size: 1,
            content_type: "text/plain",
            object_path: `pending/${id}`,
            upload_mode: "relay",
            upload_completed_at: new Date().toISOString(),
          })
        ).error,
      );
    /** The same files, shared out between two memos in another order each time. */
    const halves = () => {
      const mixed = shuffle(files);
      return [mixed.slice(0, 8), mixed.slice(8)];
    };
    // Creating is one at a time in an account, so what it meets here are edits.
    const create = () =>
      tally(
        client.rpc("notes_create_batch", {
          ...actor,
          p_kind: "memo",
          p_items: halves().map((file_ids) => ({ title: "m", body: "", file_ids })),
        }),
      );
    const add = async () => {
      const memos = data(
        await client
          .from("notes")
          .insert(
            [1, 2].map(() => ({
              owner_id: ownerId,
              author_owner_id: ownerId,
              kind: "memo",
              title: "m",
            })),
          )
          .select("id,version"),
      );
      const split = halves();
      await tally(
        client.rpc("notes_update_batch", {
          ...actor,
          p_kind: "memo",
          p_items: memos.map((memo, i) => ({
            ...memo,
            title: "m",
            body: "",
            add_file_ids: split[i],
          })),
        }),
      );
    };
    await Promise.all([create(), add(), add(), add()]);
  };
  await Promise.all(Array.from({ length: 4 }, () => repeat(5, attach)));
  assert.deepEqual(outcomes(), []);
  ok(true, "nor do batches that attach the same files to different memos");

  console.log(`Completed ${count()} checks. Sensitive output suppressed.`);
} catch (error) {
  reportFailure(stage, error);
} finally {
  if (ownerId) await removeOwner(local, ownerId);
}
