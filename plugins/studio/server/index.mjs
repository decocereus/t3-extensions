import { timelineImages } from "./timeline-images.mjs";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";
import { validate } from "../web/model.ts";
import { sceneBridge } from "./scenes.mjs";
import { generator } from "./generate.mjs";
import { ingest, exportManager, run } from "./media.mjs";

function media(req, res, file, video) {
  const size = NodeFS.statSync(file).size;
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  const start = Number(range?.[1] || 0),
    end = Math.min(size - 1, Number(range?.[2] || size - 1));
  if (start > end) return res.writeHead(416, { "Content-Range": "bytes */" + size }).end();
  if (range) res.setHeader("Content-Range", `bytes ${start}-${end}/${size}`);
  res.writeHead(range ? 206 : 200, {
    "Content-Type": video ? "video/mp4" : "image/jpeg",
    "Content-Length": end - start + 1,
    "Accept-Ranges": "bytes",
  });
  const stream = NodeFS.createReadStream(file, { start, end });
  res.on("close", () => stream.destroy());
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

function openProject(root, generationCli) {
  NodeFS.mkdirSync(NodePath.join(root, "frames"), { recursive: true });
  const save = (file, data) => {
    const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".tmp");
    NodeFS.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
    NodeFS.renameSync(tmp, NodePath.join(root, file));
    if (file === "job.json" && ["complete", "cancelled", "archived"].includes(data.status))
      save("receipt-" + data.key + ".json", data);
  };
  const load = (file, fallback) => {
    try {
      return JSON.parse(NodeFS.readFileSync(NodePath.join(root, file), "utf8"));
    } catch (e) {
      if (e.code === "ENOENT") return fallback;
      throw e;
    }
  };
  if (
    !NodeFS.existsSync(NodePath.join(root, "timeline.json")) &&
    !NodeFS.existsSync(NodePath.join(root, "last-good.json"))
  )
    save("timeline.json", { ratio: "16:9", clips: [] });
  const images = timelineImages(root);
  const assets = () => load("assets.json", []);
  const add = async (file, name, id) => {
    if (id && assets().some((asset) => asset.id === id)) return;
    const media = id ? NodePath.join(root, "media", id) : null;
    const source = media ? NodePath.join(media, "source") : null;
    let orphan;
    if (media && NodeFS.existsSync(media)) {
      orphan = NodePath.join(root, "generations", id, "unfinished-" + NodeCrypto.randomUUID());
      NodeFS.renameSync(media, orphan);
      if (file === source) file = NodePath.join(orphan, "source");
    }
    const a = await ingest(root, file, name, id);
    save("assets.json", [...assets(), a]);
    if (orphan) {
      // Only remove generated previews. Leave any unrecognized files intact.
      for (const f of ["preview.mp4", "strip.jpg"])
        NodeFS.rmSync(NodePath.join(orphan, f), { force: true });
      if (!NodeFS.readdirSync(orphan).length) NodeFS.rmdirSync(orphan);
    }
    return a;
  };
  const gen = generator(root, load, save, add, generationCli);
  const exports = exportManager(root);
  const digest = (s) => NodeCrypto.createHash("sha256").update(s).digest("hex");
  const timeline = NodePath.join(root, "timeline.json");
  let lastRevision;
  function recover() {
    const backup = validate(load("last-good.json"), assets());
    if (!NodeFS.existsSync(timeline)) {
      NodeFS.writeFileSync(timeline, JSON.stringify(backup, null, 2) + "\n", { flag: "wx" });
      return;
    }
    const raw = NodeFS.readFileSync(timeline);
    try {
      validate(JSON.parse(raw), assets());
    } catch {
      NodeFS.writeFileSync(
        NodePath.join(root, "invalid-" + NodeCrypto.randomUUID() + ".json"),
        raw,
        { flag: "wx" },
      );
      save("timeline.json", backup);
      return;
    }
    throw Error("The timeline is valid again. Refresh before editing.");
  }
  const snapshot = () => {
    const list = assets();
    if (!list.every((a) => /^[a-f0-9-]{36}$/.test(a.id))) throw Error("Invalid asset identifier.");
    let cut;
    try {
      cut = validate(load("timeline.json"), list);
    } catch (e) {
      throw Error(
        "Invalid timeline. " +
          (e instanceof SyntaxError ? "Check timeline.json for incomplete JSON." : e.message),
        { cause: e },
      );
    }
    const revision = digest(JSON.stringify(cut));
    if (revision !== lastRevision) {
      save("last-good.json", cut);
      lastRevision = revision;
    }
    return { path: root, cut, assets: list, revision, job: gen.job(), output: exports.status() };
  };
  const scenes = sceneBridge(root, snapshot, save, exports);
  const busy = () =>
    ["submitting", "waiting", "preparing"].includes(gen.job()?.status) ||
    exports.status()?.stage === "rendering";
  return { root, gen, exports, images, assets, save, add, snapshot, digest, scenes, recover, busy };
}

export function shouldResume(project) {
  return NodeFS.existsSync(NodePath.join(project.path, "job.json"));
}

export function open({ project, generationCli, peers, busy }) {
  const {
    root,
    gen,
    exports,
    images,
    assets,
    save,
    add,
    snapshot,
    digest,
    scenes,
    recover,
    busy: isBusy,
  } = openProject(project.path, generationCli);
  gen.resume();
  return {
    scenes,
    busy: isBusy,
    async receive({ type, path, name }) {
      if (type !== "video/mp4") throw Error("Studio expects a video clip");
      const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".part");
      try {
        await NodeFS.promises.copyFile(
          path,
          tmp,
          NodeFS.constants.COPYFILE_EXCL | NodeFS.constants.COPYFILE_FICLONE,
        );
        return await add(tmp, name);
      } finally {
        await NodeFS.promises.rm(tmp, { force: true });
      }
    },
    stop() {
      gen.stop();
      exports.stop();
    },
    async handle({ route, id, file, req, res, reply, read }) {
      if (req.method === "GET") {
        if (route === "state") {
          const state = snapshot();
          return reply({
            ...state,
            processing: busy(),
            transport: id ? scenes.command(id, state.revision) : undefined,
          });
        }
        if (
          route === "timeline-image" &&
          /^[a-f0-9-]{36}$/.test(id) &&
          /^(wave|[0-9]{1,12})$/.test(file)
        ) {
          const asset = assets().find((a) => a.id === id);
          if (!asset) return res.writeHead(404).end();
          const bytes = await images(asset, file);
          res.writeHead(200, {
            "Content-Type": file === "wave" ? "image/png" : "image/jpeg",
            "Cache-Control": "private,max-age=3600",
          });
          return res.end(bytes);
        }
        if (
          route === "media" &&
          /^[0-9a-f-]{36}$/.test(id) &&
          ["preview.mp4", "strip.jpg"].includes(file)
        )
          return media(req, res, NodePath.join(root, "media", id, file), file === "preview.mp4");
      }
      if (req.method !== "POST") return res.writeHead(405).end();
      if (route === "import" || route === "frame") {
        const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[
          req.headers["content-type"]
        ];
        if (route === "frame" && (!ext || Number(req.headers["content-length"]) > 20000000))
          throw Error("Choose a PNG, JPEG or WebP under 20 MB.");
        const tmp = NodePath.join(root, NodeCrypto.randomUUID() + ".part");
        try {
          await NodeStreamPromises.pipeline(req, NodeFS.createWriteStream(tmp, { flags: "wx" }));
          if (route === "frame") {
            if (NodeFS.statSync(tmp).size > 20000000) throw Error("Image is too large.");
            const codec = (
              await run(
                "ffprobe",
                [
                  "-v",
                  "error",
                  "-protocol_whitelist",
                  "file",
                  "-format_whitelist",
                  "jpeg_pipe,png_pipe,webp_pipe",
                  "-show_entries",
                  "stream=codec_name",
                  "-of",
                  "csv=p=0",
                  tmp,
                ],
                "",
                5000,
              ).catch(() => "")
            ).trim();
            if (codec !== { jpg: "mjpeg", png: "png", webp: "webp" }[ext])
              throw Error("Choose a readable JPEG, PNG or WebP image.");
            const key = digest(NodeFS.readFileSync(tmp)) + "." + ext;
            NodeFS.renameSync(tmp, NodePath.join(root, "frames", key));
            return reply({ key });
          }
          return reply(await add(tmp, decodeURIComponent(id).slice(0, 200)));
        } finally {
          NodeFS.rmSync(tmp, { force: true });
        }
      }

      const data = await read();
      if (route === "cancel-export") {
        exports.cancel(data.id);
        return reply({});
      }
      if (route === "restore") {
        recover();
        return reply(snapshot());
      }
      if (route === "cancel") {
        await gen.cancel(data.key);
        return reply({});
      }
      if (route === "archive") {
        gen.archive(data.key);
        return reply({});
      }
      if (route === "share") return reply(await scenes.share(data));
      if (route === "agent") {
        const owner = peers().find((p) => p.scenes.has(data.scene));
        return reply(await (owner?.scenes ?? scenes).invoke(data));
      }
      if (route === "ack") {
        return reply({ remaining: scenes.ack(data.view, data.id) });
      }
      if (route === "revoke") {
        scenes.revoke(data.view);
        return reply({});
      }
      if (route === "quote") return reply(await gen.quote(data));
      if (route === "generate") return reply(await gen.submit(data.key));
      if (route === "retry") {
        await gen.retry(data.key);
        return reply({});
      }
      const state = snapshot();
      if (state.revision !== data.revision)
        return reply({ error: "The timeline changed. Review it and retry your edit." }, 409);
      if (route === "save") {
        save("timeline.json", validate(data.cut, state.assets));
        return reply(snapshot());
      }
      if (route === "export-start")
        return reply(exports.begin(state.cut, state.assets, data.settings));
      if (route === "export") return reply({ path: await exports.run(state.cut, state.assets) });
      return res.writeHead(404).end();
    },
  };
}
