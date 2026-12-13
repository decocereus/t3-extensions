import test from "node:test";
import assert from "node:assert/strict";
import { isResource, parseRange, uploadGrant, uploadLimit } from "./resources.mjs";

const id = "01234567-89ab-4cde-8f01-23456789abcd";

test("Single byte ranges are resolved and every other form is refused", () => {
  assert.equal(parseRange(undefined, 100), null);
  for (const [header, start, end] of [
    ["bytes=0-9", 0, 9],
    ["bytes=90-", 90, 99],
    ["bytes=90-500", 90, 99],
    ["bytes=-10", 90, 99],
    ["bytes=-500", 0, 99],
  ])
    assert.deepEqual(parseRange(header, 100), { start, end }, header);
  for (const header of [
    "bytes=100-",
    "bytes=9-0",
    "bytes=-0",
    "bytes=-",
    "bytes=0-1,4-5",
    "items=0-1",
    "bytes=a-b",
    "bytes=0x1-2",
    "",
  ])
    assert.equal(parseRange(header, 100), false, header);
  assert.equal(parseRange("bytes=0-", 0), false);
  assert.equal(parseRange("bytes=-5", 0), false);
});

test("Only the contract's media routes are resources", () => {
  for (const route of [
    `media/${id}/preview.mp4`,
    `media/${id}/strip.jpg`,
    `timeline-image/${id}/wave`,
    `timeline-image/${id}/1200`,
    `video/${id}/clip-1.mp4`,
  ])
    assert.equal(isResource(route), true, route);
  for (const route of [
    "state",
    "agent",
    `media/${id}/source`,
    `media/${id}/preview.mp4/../source`,
    `media/../${id}/preview.mp4`,
    `media/${id}/%2e%2e`,
    `video/${id}/../clips.mp4`,
    `video/${id}/clips.json`,
    `video/${id}/clip-1.mp4\n`,
    `/media/${id}/strip.jpg`,
    undefined,
  ])
    assert.equal(isResource(route), false, String(route));
});

test("Upload grants check the route, type and size", () => {
  const settings = encodeURIComponent(JSON.stringify({ start: 0, length: 1, count: 1 }));
  for (const route of ["import/my%20clip.mp4", "upload/" + settings])
    assert.equal(uploadGrant({ route, size: 5, contentType: "video/mp4" }).size, 5);
  // Browsers leave the type empty for files they do not recognize.
  assert.equal(
    uploadGrant({ route: "import/a.mkv", size: 5, contentType: "" }).contentType,
    "application/octet-stream",
  );
  const refused = (status, grant) =>
    assert.throws(() => uploadGrant(grant), { status }, JSON.stringify(grant));
  const contentType = "video/mp4";
  refused(413, { route: "import/a.mp4", size: 536870913, contentType });
  refused(413, { route: "frame", size: 20000001, contentType: "image/png" });
  refused(400, { route: "frame", size: 10, contentType });
  refused(400, { route: "import/a.mp4", size: 0, contentType });
  refused(400, { route: "import/a.mp4", size: 1.5, contentType });
  refused(400, { route: "import/a.mp4", size: "5", contentType });
  refused(400, { route: "import/a.mp4", size: 5, contentType: "video/mp4\r\nx: y" });
  refused(400, { route: "state", size: 5, contentType });
  refused(400, { route: "upload/not-json", size: 5, contentType });
  refused(400, { route: "import/%E0%A4%A", size: 5, contentType });
  refused(400, { route: "import/a%0Ab", size: 5, contentType });
  assert.equal(uploadLimit("import/a/b"), null);
});
