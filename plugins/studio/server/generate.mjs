import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { models, validRatio } from "../shared/model.ts";
import { run } from "./media.mjs";

export const TERMINAL_JOB_STATUSES = new Set(["complete", "cancelled", "archived"]);
export const VALID_JOB_STATUSES = new Set([
  "submitting",
  "waiting",
  "preparing",
  "complete",
  "cancelled",
  "interrupted",
  "archived",
]);

const CORRUPT_JOB_ERROR =
  "Generation paused. Repair job.json or check your Sume jobs and move the damaged receipt aside. Editing is still available.";

export function validateJobRecord(record) {
  if (record === null || record === undefined) return null;
  if (
    typeof record !== "object" ||
    Array.isArray(record) ||
    !/^[0-9a-f-]{36}$/.test(record.key) ||
    (record.id && !/^job_[\w-]+$/.test(record.id)) ||
    (["waiting", "preparing"].includes(record.status) && !record.id) ||
    !VALID_JOB_STATUSES.has(record.status) ||
    typeof record.name !== "string"
  )
    throw Error("Invalid receipt.");
  return record;
}

export function readJobRecord(root) {
  const file = NodePath.join(root, "job.json");
  let raw;
  try {
    raw = NodeFS.readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { exists: false, corrupt: false, record: null };
    return {
      exists: true,
      corrupt: true,
      record: { key: "invalid", status: "interrupted", name: "Sume", error: CORRUPT_JOB_ERROR },
    };
  }
  try {
    const record = validateJobRecord(JSON.parse(raw));
    if (record === null) throw Error("Invalid receipt.");
    return { exists: true, corrupt: false, record };
  } catch {
    return {
      exists: true,
      corrupt: true,
      record: { key: "invalid", status: "interrupted", name: "Sume", error: CORRUPT_JOB_ERROR },
    };
  }
}

export function generationPendingJob(projectId, record, corrupt = false) {
  if (!record || TERMINAL_JOB_STATUSES.has(record.status)) return null;
  const isCorrupt = corrupt || record.key === "invalid";
  return {
    projectId,
    key: record.key,
    kind: "generation",
    status: isCorrupt ? "corrupt" : record.status,
    resumable: !isCorrupt && Boolean(record.id && ["waiting", "preparing"].includes(record.status)),
    blocksLifecycle: true,
  };
}

export function request(spec, dir) {
  const m = models.find((item) => item.id === spec.model);
  const { prompt, duration, ratio, resolution, start, end } = spec;
  if (
    !m ||
    !validRatio(ratio) ||
    typeof prompt !== "string" ||
    !prompt.trim() ||
    !m.sizes.includes(resolution) ||
    !Number.isInteger(duration) ||
    duration < m.min ||
    duration > m.max ||
    (m.images === 0 && duration % 2) ||
    (start && !m.images) ||
    (end && (!start || m.images < 2))
  )
    throw Error("Check the prompt, frames and model settings.");
  const args = ["run", m.id, "--input", "-", "--json"];
  for (const [flag, frame] of [
    ["--image", start],
    ["--end-image", end],
  ]) {
    if (!frame) continue;
    if (!/^(?:[0-9a-f-]{36}|[a-f0-9]{64})\.(jpg|png|webp)$/.test(frame))
      throw Error("Invalid frame.");
    args.push(flag, NodePath.join(dir, frame));
  }
  const body = JSON.stringify({
    prompt,
    duration,
    resolution,
    aspect_ratio: start ? undefined : ratio,
    generate_audio: m.id.startsWith("kling") || !m.images ? true : undefined,
  });
  return { args, body };
}

export function generator(
  root,
  load,
  save,
  add,
  cli = (args, input, signal) =>
    run("sume", args, input, args[1] === "wait" ? 3700000 : 60000, signal),
) {
  let offer;
  let running = false;
  let stopping = false;
  let controller;
  let activeWait = null;
  const folder = NodePath.join(root, "generations");
  const job = () => {
    try {
      return validateJobRecord(load("job.json", null) ?? null);
    } catch {
      return {
        key: "invalid",
        status: "interrupted",
        name: "Sume",
        error: CORRUPT_JOB_ERROR,
      };
    }
  };
  function startWait(record) {
    const task = wait(record);
    activeWait = task;
    void task.finally(() => {
      if (activeWait === task) activeWait = null;
    });
    return task;
  }
  async function wait(record) {
    running = true;
    controller = new AbortController();
    const dir = NodePath.join(folder, record.key);
    try {
      await NodeFSP.mkdir(dir, { recursive: true });
      const source = NodePath.join(root, "media", record.key, "source");
      let file;
      if (record.status === "preparing") {
        const downloaded = (await NodeFSP.readdir(dir)).find((f) => /\.(mp4|mov|webm)$/i.test(f));
        if (downloaded) file = NodePath.join(dir, downloaded);
        else if (
          await NodeFSP.stat(source).then(
            (s) => s.isFile(),
            () => false,
          )
        )
          file = source;
      }
      if (!file) {
        await cli(
          ["jobs", "wait", record.id, "-o", dir + "/", "--quiet", "--timeout", "60m", "--json"],
          "",
          controller.signal,
        );
        if (stopping || job()?.status === "cancelled") return;
        const result = (await NodeFSP.readdir(dir)).find((f) => /\.(mp4|mov|webm)$/i.test(f));
        if (!result) throw Error("Sume returned no video.");
        file = NodePath.join(dir, result);
      }
      if (stopping || job()?.status === "cancelled") return;
      save("job.json", { ...record, status: "preparing" });
      await add(file, record.name, record.key);
      save("job.json", { ...record, status: "complete", finishedAt: Date.now() });
    } catch (e) {
      if (!stopping && job()?.key === record.key && job()?.status !== "cancelled")
        save("job.json", { ...record, status: "interrupted", error: e.message });
    } finally {
      running = false;
    }
  }
  function resume() {
    if (running || stopping) return;
    const record = job();
    if (record?.id && ["waiting", "preparing"].includes(record.status)) void startWait(record);
    if (record?.status === "submitting")
      save("job.json", {
        ...record,
        status: "interrupted",
        error: "No receipt saved. Check Sume jobs before starting another generation.",
      });
  }
  async function send(meta) {
    const { args, body } = request(meta.spec, NodePath.join(root, "frames"));
    const { key, usd } = meta;
    save("job.json", { ...meta, status: "submitting" });
    controller = new AbortController();
    try {
      const output = await cli(
        [...args, "--no-wait", "--max-usd", String(usd), "--idempotency-key", key],
        body,
        controller.signal,
      );
      const result = JSON.parse(output.slice(output.indexOf("{")));
      const id =
        result.job_id ?? result.id ?? result.job?.id ?? result.data?.job_id ?? result.data?.id;
      if (typeof id !== "string" || !/^job_[\w-]{8,}$/.test(id))
        throw Error("No job ID returned. Check Sume before recovering.");
      const record = { ...meta, id, status: "waiting" };
      save("job.json", record);
      if (!stopping) void startWait(record);
      return record;
    } catch (e) {
      save("job.json", { ...meta, status: "interrupted", error: e.message });
      throw e;
    }
  }
  function available() {
    const current = job();
    if (
      running ||
      stopping ||
      (current && !["complete", "cancelled", "archived"].includes(current.status))
    )
      throw Error("Resolve the current generation before starting another.");
  }
  return {
    job,
    isRunning: () => running,
    waitIdle: () => activeWait ?? Promise.resolve(),
    stop() {
      stopping = true;
      controller?.abort();
    },
    async cancel(key) {
      const record = job();
      if (!record?.id || record.key !== key || record.status !== "waiting")
        throw Error("This job cannot be cancelled.");
      await cli(["jobs", "cancel", record.id, "--json"]);
      const latest = job();
      if (latest?.key !== key || !["waiting", "interrupted"].includes(latest.status))
        throw Error("Generation already advanced. Check Media.");
      save("job.json", { ...record, status: "cancelled" });
      controller?.abort();
    },
    archive(key) {
      const r = job();
      if (r?.status !== "interrupted" || key === "invalid" || r.key !== key || running)
        throw Error("Check the interrupted job again.");
      save("job.json", { ...r, status: "archived" });
    },
    resume,
    async quote(spec) {
      available();
      const { args, body } = request(spec, NodePath.join(root, "frames"));
      const output = await cli([...args, "--dry-run"], body);
      const price = JSON.parse(output.slice(output.indexOf("{"))).estimate?.usd;
      if (
        !["string", "number"].includes(typeof price) ||
        !String(price).trim() ||
        !Number.isFinite(Number(price)) ||
        Number(price) < 0
      )
        throw Error("Sume did not return a price.");
      offer = {
        key: NodeCrypto.randomUUID(),
        usd: Number(price),
        spec: structuredClone(spec),
        model: models.find((m) => m.id === spec.model).name,
        name: spec.prompt.slice(0, 60) + ".mp4",
        expires: Date.now() + 300000,
      };
      return { key: offer.key, usd: offer.usd, expires: offer.expires };
    },
    async submit(key) {
      available();
      if (!offer || key !== offer.key || Date.now() > offer.expires)
        throw Error("Get a fresh estimate.");
      const meta = { ...offer, startedAt: Date.now() };
      offer = undefined;
      return send(meta);
    },
    async retry(key) {
      const record = job();
      if (record?.status !== "interrupted" || running || stopping || record.key !== key)
        throw Error("No matching interrupted job.");
      const clean = { ...record, error: undefined };
      if (!record.id) {
        if (!record.expires || Date.now() > record.expires)
          throw Error("The price has expired. Check your Sume jobs before archiving this receipt.");
        if (!record.spec || !Number.isFinite(record.usd))
          throw Error("Check Sume jobs for the original receipt.");
        return send(clean);
      }
      save("job.json", { ...clean, status: "waiting" });
      void startWait(clean);
    },
  };
}
