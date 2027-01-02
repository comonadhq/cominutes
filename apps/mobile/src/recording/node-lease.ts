import { createHash } from "node:crypto";
import {
  type BigIntStats,
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";

function hasCode(cause: unknown, ...codes: string[]) {
  return (
    cause instanceof Error &&
    "code" in cause &&
    typeof cause.code === "string" &&
    codes.includes(cause.code)
  );
}

function socketName(token: string) {
  return "/tmp/cominutes-" + token + ".sock";
}

function proof(ownerToken: string, sessionId: string, root: string) {
  return JSON.stringify({ ownerToken, sessionId, root });
}

const timeoutMs = 750;

function matchesOwner(reply: string, token: string, root: string) {
  let owner: unknown;
  try {
    owner = JSON.parse(reply);
  } catch {
    return false;
  }
  return (
    typeof owner === "object" &&
    owner !== null &&
    "ownerToken" in owner &&
    owner.ownerToken === token &&
    "root" in owner &&
    owner.root === root
  );
}

function probe(token: string, root: string) {
  const socketPath = socketName(token);
  const socket = inspect(socketPath);
  const maxLength = JSON.stringify(root).length + 1024;
  return new Promise<boolean>((resolve, reject) => {
    const client = createConnection(socketPath);
    const timer = setTimeout(() => {
      client.destroy();
      reject(Error("owner unavailable"));
    }, timeoutMs);
    let reply = "";
    client.setEncoding("utf8");
    client.on("data", (part) => {
      reply += part;
      if (reply.length > maxLength) {
        resolve(false);
        client.destroy();
      }
    });
    client.once("end", () => resolve(matchesOwner(reply, token, root)));
    client.once("error", (cause) => {
      if (hasCode(cause, "ENOENT")) resolve(false);
      else if (hasCode(cause, "ECONNREFUSED")) {
        try {
          if (socket?.isSocket()) removeSocket(socketPath, socket);
          resolve(false);
        } catch (error) {
          reject(error);
        }
      } else reject(cause);
    });
    client.once("close", () => {
      clearTimeout(timer);
      reject(Error("incomplete proof"));
    });
  });
}

function inspect(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function sameEntry(actual: BigIntStats, expected: BigIntStats) {
  return actual.dev === expected.dev && actual.ino === expected.ino;
}

function removeSocket(path: string, original: BigIntStats) {
  const current = inspect(path);
  if (current?.isSocket() && sameEntry(current, original))
    rmSync(path, { force: true });
}

function removeOwner(directory: string, original: BigIntStats, token?: string) {
  try {
    const current = inspect(directory);
    if (!current?.isDirectory() || !sameEntry(current, original)) return;
    if (token) {
      const path = join(directory, token);
      const lock = inspect(path);
      if (lock && !lock.isFile()) return;
      if (lock) unlinkSync(path);
    }
    rmdirSync(directory);
  } catch (cause) {
    if (!hasCode(cause, "ENOENT", "ENOTDIR", "ENOTEMPTY", "EEXIST"))
      throw cause;
  }
}

function readOwner(file: string) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 1024) return undefined;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let owner: unknown;
  try {
    if (!stat.size) return undefined;
    owner = JSON.parse(readFileSync(fd, "utf8"));
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    throw cause;
  } finally {
    closeSync(fd);
  }
  if (
    typeof owner !== "object" ||
    !owner ||
    !("ownerToken" in owner) ||
    typeof owner.ownerToken !== "string" ||
    !/^[0-9a-f-]{36}$/.test(owner.ownerToken) ||
    !("socketPath" in owner) ||
    owner.socketPath !== socketName(owner.ownerToken) ||
    !("pid" in owner) ||
    typeof owner.pid !== "number" ||
    !Number.isSafeInteger(owner.pid) ||
    owner.pid <= 0
  )
    return undefined;
  return owner.ownerToken;
}

async function reclaim(directory: string, root: string) {
  try {
    const original = inspect(directory);
    if (!original) return true;
    if (!original.isDirectory()) return false;
    const names = readdirSync(directory);
    const token = names[0];
    if (names.length === 0) {
      removeOwner(directory, original);
      return true;
    }
    if (
      names.length !== 1 ||
      !token ||
      readOwner(join(directory, token)) !== token
    )
      return false;
    if (await probe(token, root)) return false;
    removeOwner(directory, original, token);
    return true;
  } catch (cause) {
    if (hasCode(cause, "ENOENT")) return true;
    throw cause;
  }
}

const startup = /^\.mobile-start\.(.+)\.\d+$/;
const pending = /^\.mobile-owner\.(.+)\.pending\.([0-9a-f-]{36})$/;

function markerSession(name: string) {
  return (
    startup.exec(name)?.[1] ??
    pending.exec(name)?.[1] ??
    /^\.mobile-owner\.(.+)\.(?:lease|lock)$/.exec(name)?.[1]
  );
}

async function clearMarkers(root: string, id: string) {
  const lock = join(root, ".mobile-owner." + id + ".lock");
  const legacy = inspect(lock);
  if (legacy) {
    if (!legacy.isFile()) return false;
    const token = readOwner(lock);
    if (token && (await probe(token, root))) return false;
    const current = inspect(lock);
    if (current && !sameEntry(current, legacy)) return false;
    if (current) rmSync(lock, { force: true });
  }
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    if (startup.exec(name)?.[1] === id) rmSync(path, { force: true });
    const match = pending.exec(name);
    const token = match?.[2];
    if (match?.[1] === id && token) {
      const original = inspect(path);
      if (original?.isDirectory() && !(await probe(token, root)))
        removeOwner(path, original, token);
    }
  }
  return true;
}

function publish(
  directory: string,
  ownerToken: string,
  socketPath: string,
  temp: string,
) {
  mkdirSync(temp, { mode: 0o700 });
  const original = inspect(temp);
  if (!original?.isDirectory()) throw Error("invalid lease");
  try {
    const fd = openSync(
      join(temp, ownerToken),
      constants.O_WRONLY |
        constants.O_NOFOLLOW |
        constants.O_CREAT |
        constants.O_EXCL,
      0o600,
    );
    try {
      writeFileSync(
        fd,
        JSON.stringify({ ownerToken, socketPath, pid: process.pid }),
      );
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, directory);
      return original;
    } catch (cause) {
      if (hasCode(cause, "ENOTEMPTY", "EEXIST")) return undefined;
      throw cause;
    }
  } finally {
    removeOwner(temp, original, ownerToken);
  }
}

function leaseName(id: string) {
  return ".mobile-lease." + createHash("sha256").update(id).digest("hex");
}

export async function listSessions(root: string) {
  const sessions = new Set<string>();
  const leases = new Set<string>();
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const id = markerSession(entry.name);
    if (id) sessions.add(id);
    else if (/^\.mobile-lease\.[0-9a-f]{64}$/.test(entry.name)) {
      if (entry.isDirectory()) leases.add(entry.name);
    } else if (entry.isDirectory() || entry.isSymbolicLink())
      sessions.add(entry.name);
  }
  for (const id of sessions) leases.delete(leaseName(id));
  for (const name of leases) await reclaim(join(root, name), root);
  return [...sessions];
}

async function listen(socketPath: string, reply: string) {
  const autoUnlinkPath = socketName(crypto.randomUUID());
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    client.setTimeout(timeoutMs, () => client.destroy());
    client.end(reply);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(autoUnlinkPath, resolve);
    });
    server.unref();
    const socket = inspect(autoUnlinkPath);
    if (!socket?.isSocket()) throw Error("invalid socket");
    chmodSync(autoUnlinkPath, 0o600);
    renameSync(autoUnlinkPath, socketPath);
    return () => {
      server.close();
      removeSocket(socketPath, socket);
    };
  } catch (cause) {
    if (server.listening) server.close();
    throw cause;
  }
}

export async function claim(root: string, id: string) {
  const directory = join(root, leaseName(id));
  const legacy = join(root, ".mobile-owner." + id + ".lease");
  if (!(await reclaim(legacy, root)) || !(await reclaim(directory, root)))
    return undefined;
  const ownerToken = crypto.randomUUID();
  const socketPath = socketName(ownerToken);
  const temp = join(root, ".mobile-owner." + id + ".pending." + ownerToken);
  const close = await listen(socketPath, proof(ownerToken, id, root));
  let owned = false;
  try {
    const original = publish(directory, ownerToken, socketPath, temp);
    if (!original) return undefined;
    try {
      owned = await clearMarkers(root, id);
      if (!owned) return undefined;
    } finally {
      if (!owned) removeOwner(directory, original, ownerToken);
    }
    return () => {
      try {
        removeOwner(directory, original, ownerToken);
      } finally {
        close();
      }
    };
  } finally {
    if (!owned) close();
  }
}
