import assert from "node:assert/strict";
import test from "node:test";
import { buildAtlasBody, findAtlasModel, readAtlasSchema } from "./AtlasCloud.js";

test("findAtlasModel requires a visible video model", () => {
  const catalog = {
    data: [{ model: "google/veo", type: "Video", display_console: true, schema: "https://schema" }],
  };
  assert.equal(findAtlasModel(catalog, "google/veo").schema, "https://schema");
  assert.throws(() => findAtlasModel(catalog, "missing"));
});

test("readAtlasSchema discovers live routes and fields", () => {
  const schema = readAtlasSchema({
    paths: { "/create": { post: {} }, "/result/{request_id}": { get: {} } },
    components: { schemas: { Input: { properties: { model: {}, prompt: {}, duration: {} } } } },
  });
  assert.equal(schema.createPath, "/create");
  assert.equal(schema.resultPath, "/result/{request_id}");
  assert.equal(schema.inputFields.has("duration"), true);
});

test("buildAtlasBody only forwards fields declared by the model schema", () => {
  const body = buildAtlasBody(
    {
      model: "google/veo",
      prompt: "scene",
      duration: 4,
      aspectRatio: "16:9",
      resolution: "720p",
      seed: 7,
    },
    new Set(["model", "prompt", "duration", "aspect_ratio"])
  );
  assert.deepEqual(body, {
    model: "google/veo",
    prompt: "scene",
    duration: 4,
    aspect_ratio: "16:9",
  });
});
