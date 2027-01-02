import { chmodSync, lstatSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { randomUUID } from "node:crypto";
import {
  RecordingMomentSchema,
  ok,
  err,
  type RecordingMoment,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlRow,
} from "@cominutes/core";
import type { MomentBlobStore } from "../capture/screen-snapshot";
import { Schema } from "effect";

export const APPEND_QUICK_NOTE = `CREATE TRIGGER IF NOT EXISTS append_owner_note AFTER INSERT ON recording_moments WHEN NEW.kind='quick_note' BEGIN
 INSERT INTO desktop_scratchpads(recording_id,markdown_text,updated_at_ms)
 VALUES (NEW.recording_id,printf('[%02d:%02d] %s', NEW.offset_ms/60000,NEW.offset_ms/1000%60,NEW.note_text),NEW.created_at_ms)
 ON CONFLICT(recording_id) DO UPDATE SET
 markdown_text=CASE WHEN markdown_text='' THEN excluded.markdown_text ELSE markdown_text||char(10)||excluded.markdown_text END,
 updated_at_ms=max(updated_at_ms,excluded.updated_at_ms);
 END`;

const valid = Schema.is(RecordingMomentSchema);
function decode(row: SqlRow): RecordingMoment | undefined {
  const json = row["annotation_strokes_json"];
  const strokes: unknown =
    typeof json === "string" ? JSON.parse(json) : undefined;
  const fields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (value !== null && key !== "annotation_strokes_json")
      fields[key.replace(/_([a-z])/g, (part) => part.slice(1).toUpperCase())] =
        value;
  }
  if (strokes !== undefined) fields["strokes"] = strokes;
  return valid(fields) ? fields : undefined;
}

function socketPath(token: string) {
  return `/tmp/cm-pin-${token}.sock`;
}

function removeSocket(path: string) {
  if (lstatSync(path, { throwIfNoEntry: false })?.isSocket())
    rmSync(path, { force: true });
}

function listenForProbes(ownerToken: string) {
  const path = socketPath(ownerToken);
  const reply = JSON.stringify({ ownerToken });
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.end(reply, () => socket.destroy());
  });
  return new Promise<typeof server | undefined>((resolve) => {
    server.once("error", () => resolve(undefined));
    server.listen(path, () => {
      try {
        chmodSync(path, 0o600);
        server.unref();
        resolve(server);
      } catch {
        server.close();
        resolve(undefined);
      }
    });
  });
}

type OwnerStatus = "alive" | "dead" | "indeterminate";

const MAX_OWNER_REPLY_LENGTH = 4096;
const parseOwnerReply = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      ownerToken: Schema.String.check(
        Schema.isTrimmed(),
        Schema.isPattern(/^[^\p{Cc}\p{Cs}\uFFFD]+$/u),
      ),
    }),
  ),
  { onExcessProperty: "error" },
);

function replyStatus(reply: string, ownerToken: string): OwnerStatus {
  const parsed = parseOwnerReply(reply);
  if (parsed._tag === "None") return "indeterminate";
  const stringLiterals = reply.match(/"(?:\\.|[^"\\])*"/g);
  if (stringLiterals?.length !== 2) return "indeterminate";
  return parsed.value.ownerToken === ownerToken ? "alive" : "dead";
}

function connectionFailure(cause: unknown): OwnerStatus {
  if (
    cause instanceof Error &&
    "code" in cause &&
    (cause.code === "ENOENT" || cause.code === "ECONNREFUSED")
  )
    return "dead";
  return "indeterminate";
}

export async function probeOwner(
  path: string,
  ownerToken: string,
): Promise<OwnerStatus> {
  try {
    if (!lstatSync(path).isSocket()) return "indeterminate";
  } catch (cause) {
    return cause instanceof Error && "code" in cause && cause.code === "ENOENT"
      ? "dead"
      : "indeterminate";
  }
  let socket: Socket;
  try {
    socket = createConnection(path);
  } catch (cause) {
    return connectionFailure(cause);
  }
  return new Promise<OwnerStatus>((resolve) => {
    const deadline = setTimeout(() => finish("indeterminate"), 50);
    function finish(status: OwnerStatus) {
      clearTimeout(deadline);
      socket.destroy();
      resolve(status);
    }
    let reply = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (reply.length + chunk.length > MAX_OWNER_REPLY_LENGTH)
        return finish("indeterminate");
      reply += chunk;
    });
    socket.once("end", () => finish(replyStatus(reply, ownerToken)));
    socket.once("error", (cause) => finish(connectionFailure(cause)));
  });
}

async function dropOwner(tx: SqlExecutor, token: string) {
  const pins = await tx.run(
    "DELETE FROM moment_image_pins WHERE owner_token=?",
    [token],
  );
  if (!pins.ok) return pins;
  return tx.run("DELETE FROM moment_pin_owners WHERE owner_token=?", [token]);
}

export function momentStorage(sql: SqlAdapter, images?: MomentBlobStore) {
  const owner = randomUUID();
  let listener: ReturnType<typeof listenForProbes> | undefined;
  let closing: Promise<void> | undefined;
  const cancellation = new AbortController();
  const cancelled = (): Result<never, SqlError> =>
    err({ kind: "sql-error", message: "Moment storage closed" });
  let writes: Promise<void> | undefined;
  function withImageWrite<A>(write: () => Promise<A>): Promise<A> {
    const task = (writes ?? Promise.resolve()).then(write);
    function finish() {
      if (writes === tail) writes = undefined;
    }
    const tail = task.then(finish, finish);
    writes = tail;
    return task;
  }
  const references = `SELECT 1 FROM recording_moments WHERE image_blob_id=?
      UNION ALL SELECT 1 FROM session_moments WHERE image_blob_id=?`;
  async function hasImage(id: string): Promise<Result<boolean, SqlError>> {
    if (cancellation.signal.aborted) return cancelled();
    const row = await sql.get(references + " LIMIT 1", [id, id]);
    return row.ok ? ok(row.value !== undefined) : row;
  }
  async function pinImage(id: string, pin: string, createdAtMs: number) {
    if (cancellation.signal.aborted || closing) return cancelled();
    listener ??= listenForProbes(owner);
    if (!(await listener) || cancellation.signal.aborted || closing)
      return cancelled();
    return sql.transaction(async (tx) => {
      const registered = await tx.run(
        "INSERT INTO moment_pin_owners(owner_token,socket_path) VALUES (?,?) ON CONFLICT(owner_token) DO NOTHING",
        [owner, socketPath(owner)],
      );
      if (!registered.ok) return registered;
      return tx.run(
        "INSERT INTO moment_image_pins(image_blob_id,pin_id,owner_token,created_at_ms) VALUES (?,?,?,?)",
        [id, pin, owner, createdAtMs],
      );
    });
  }
  function releaseImagePins() {
    if (!listener) return;
    closing ??= listener.then(async (server) => {
      try {
        const result = await sql.transaction((tx) => dropOwner(tx, owner));
        if (!result.ok) throw new Error(result.error.message);
      } finally {
        if (server) {
          server.close();
          removeSocket(socketPath(owner));
        }
        listener = undefined;
      }
    });
    return closing;
  }
  async function reclaimAbandonedPins(): Promise<Result<void, SqlError>> {
    const owners = await sql.all(
      `SELECT owner_token, socket_path FROM (
        SELECT owner_token FROM moment_image_pins UNION SELECT owner_token FROM moment_pin_owners
      ) LEFT JOIN moment_pin_owners USING(owner_token) WHERE owner_token<>?`,
      [owner],
    );
    if (!owners.ok) return owners;
    for (const row of owners.value) {
      const token = row["owner_token"];
      if (typeof token !== "string")
        return err({ kind: "sql-error", message: "Invalid pin owner" });
      const path = row["socket_path"];
      const knownPath =
        /^[0-9a-f-]{36}$/.test(token) && path === socketPath(token);
      if (
        path !== null &&
        (!knownPath || (await probeOwner(path, token)) !== "dead")
      )
        continue;
      if (cancellation.signal.aborted) return cancelled();
      const removed = await sql.transaction(async (tx) => {
        const ids = await tx.all(
          "SELECT DISTINCT image_blob_id FROM moment_image_pins WHERE owner_token=?",
          [token],
        );
        if (!ids.ok) return ids;
        const dropped = await dropOwner(tx, token);
        if (!dropped.ok) return dropped;
        for (const pin of ids.value) {
          const id = pin["image_blob_id"];
          if (typeof id !== "string") continue;
          const collected = await removeUnusedImage(tx, id);
          if (!collected.ok) return collected;
        }
        return ok(undefined);
      });
      if (!removed.ok) return removed;
      if (knownPath) removeSocket(path);
    }
    return ok(undefined);
  }
  function unpin(tx: SqlExecutor, id: string, pin: string) {
    return tx.run(
      "DELETE FROM moment_image_pins WHERE image_blob_id=? AND pin_id=? AND owner_token=?",
      [id, pin, owner],
    );
  }
  async function removeUnusedImage(
    tx: SqlExecutor,
    id: string,
  ): Promise<Result<void, SqlError>> {
    const used = await tx.get(
      references +
        " UNION ALL SELECT 1 FROM moment_image_pins WHERE image_blob_id=? LIMIT 1",
      [id, id, id],
    );
    if (!used.ok) return used;
    if (used.value || !images || cancellation.signal.aborted)
      return ok(undefined);
    return (await images.remove(id)).ok
      ? ok(undefined)
      : err({ kind: "sql-error", message: "Could not remove moment image" });
  }
  async function collectImage(
    id: string,
    pin?: string,
  ): Promise<Result<void, SqlError>> {
    if (cancellation.signal.aborted) return cancelled();
    return sql.transaction(async (tx) => {
      if (pin !== undefined) {
        const released = await unpin(tx, id, pin);
        if (!released.ok) return released;
      }
      return removeUnusedImage(tx, id);
    });
  }
  function deleteWithImages<A, E>(
    column: "moment_id" | "recording_id",
    id: string,
    remove: () => Promise<Result<A, E>>,
  ): Promise<Result<A, E | SqlError>> {
    return withImageWrite(async () => {
      if (cancellation.signal.aborted) return cancelled();
      const rows = await sql.all(
        `SELECT image_blob_id FROM recording_moments WHERE ${column}=? AND image_blob_id IS NOT NULL
        UNION SELECT image_blob_id FROM session_moments WHERE ${column}=? AND image_blob_id IS NOT NULL`,
        [id, id],
      );
      if (!rows.ok) return rows;
      if (cancellation.signal.aborted) return cancelled();
      const deleted = await remove();
      if (!deleted.ok) return deleted;
      const reclaimed = await reclaimAbandonedPins();
      if (!reclaimed.ok) return reclaimed;
      for (const row of rows.value) {
        const image = row["image_blob_id"];
        if (typeof image !== "string") continue;
        const collected = await collectImage(image);
        if (!collected.ok) return collected;
      }
      return deleted;
    });
  }
  return {
    hasImage,
    pinImage,
    releaseImagePins,
    hasImageOwner: () => listener !== undefined,
    reclaimAbandonedPins,
    withImageWrite,
    cancelMomentWork: () => cancellation.abort(),
    momentSignal: cancellation.signal,
    pendingImageWrites: () => writes,
    collectImage,
    deleteWithImages,
    clearSessionMoments(recordingId: string) {
      return deleteWithImages("recording_id", recordingId, () =>
        sql.run("DELETE FROM session_moments WHERE recording_id=?", [
          recordingId,
        ]),
      );
    },
    async saveMoment(
      m: RecordingMoment,
      active: () => boolean,
    ): Promise<Result<void, SqlError>> {
      if (cancellation.signal.aborted || !active()) return cancelled();
      if (!valid(m))
        return err({ kind: "sql-error", message: "Invalid recording moment" });
      const image = "imageBlobId" in m ? m : undefined;
      return sql.transaction(async (tx) => {
        if (!active())
          return err({
            kind: "sql-error",
            message: "Recording ended",
          } satisfies SqlError);
        const saved = await tx.run(
          `INSERT INTO session_moments (moment_id,recording_id,offset_ms,created_at_ms,kind,image_blob_id,image_width,image_height,caption,source_label,annotation_strokes_json,note_text,category,label,action_text,assignee_hint)
 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            m.momentId,
            m.recordingId,
            m.offsetMs,
            m.createdAtMs,
            m.kind,
            image?.imageBlobId ?? null,
            image?.imageWidth ?? null,
            image?.imageHeight ?? null,
            image?.caption ?? null,
            image?.sourceLabel ?? null,
            m.kind === "annotated_screenshot"
              ? JSON.stringify(m.strokes)
              : null,
            m.kind === "quick_note" ? m.noteText : null,
            m.kind === "bookmark" ? m.category : null,
            m.kind === "bookmark" ? m.label : null,
            m.kind === "action_marker" ? m.actionText : null,
            m.kind === "action_marker" ? (m.assigneeHint ?? null) : null,
          ],
        );
        if (!saved.ok) return saved;
        if (image) {
          const released = await unpin(tx, image.imageBlobId, m.momentId);
          if (!released.ok) return released;
          if (released.value.changes !== 1) return cancelled();
        }
        return active() ? ok(undefined) : cancelled();
      });
    },
    async listMoments(
      recordingId: string,
    ): Promise<Result<readonly RecordingMoment[], SqlError>> {
      const rows = await sql.all(
        `SELECT * FROM recording_moments WHERE recording_id=?
 UNION ALL SELECT * FROM session_moments WHERE recording_id=?
 ORDER BY offset_ms,created_at_ms,moment_id`,
        [recordingId, recordingId],
      );
      if (!rows.ok) return rows;
      const moments: RecordingMoment[] = [];
      for (const row of rows.value) {
        const moment = decode(row);
        if (!moment)
          return err({
            kind: "sql-error",
            message: "Corrupt recording moment",
          });
        moments.push(moment);
      }
      return ok(moments);
    },
    async deleteMoment(momentId: string): Promise<Result<boolean, SqlError>> {
      return deleteWithImages("moment_id", momentId, () =>
        sql.transaction(async (tx) => {
          const staged = await tx.run(
            "DELETE FROM session_moments WHERE moment_id=?",
            [momentId],
          );
          if (!staged.ok) return staged;
          const sealed = await tx.run(
            "DELETE FROM recording_moments WHERE moment_id=?",
            [momentId],
          );
          return sealed.ok
            ? ok(staged.value.changes + sealed.value.changes > 0)
            : sealed;
        }),
      );
    },
  };
}
