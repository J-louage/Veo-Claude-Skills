import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const API_BASE = process.env.ATLASCLOUD_BASE_URL || "https://api.atlascloud.ai";
const CATALOG_URL = `${API_BASE}/api/v1/models`;
export const DEFAULT_ATLAS_MODEL = "google/veo3.1-lite/text-to-video";

type JsonObject = Record<string, unknown>;

export interface AtlasGenerationArgs {
  apiKey: string;
  model: string;
  prompt: string;
  duration: number;
  aspectRatio: "16:9" | "9:16";
  resolution: "720p" | "1080p";
  seed?: number;
  output: string;
  timeout: number;
}

interface AtlasModel {
  model?: string;
  type?: string;
  display_console?: boolean;
  schema?: string;
}

export interface AtlasSchemaInfo {
  createPath: string;
  resultPath: string;
  inputFields: Set<string>;
}

function dataOf(value: JsonObject): JsonObject {
  return value.data && typeof value.data === "object" ? (value.data as JsonObject) : value;
}

async function readJson(response: Response, operation: string): Promise<JsonObject> {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Atlas Cloud ${operation} ${response.status}: ${text}`);
  }
  try {
    return JSON.parse(text) as JsonObject;
  } catch {
    throw new Error(`Atlas Cloud ${operation} returned invalid JSON`);
  }
}

export function findAtlasModel(catalog: JsonObject, modelName: string): AtlasModel {
  const models = Array.isArray(catalog.data) ? (catalog.data as AtlasModel[]) : [];
  const model = models.find((entry) => entry.model === modelName);
  if (!model) throw new Error(`Model is not in the live Atlas Cloud catalog: ${modelName}`);
  if (model.type !== "Video" || model.display_console !== true || !model.schema) {
    throw new Error(`Model is not an enabled Atlas Cloud video model: ${modelName}`);
  }
  return model;
}

export function readAtlasSchema(schema: JsonObject): AtlasSchemaInfo {
  const paths = (schema.paths ?? {}) as Record<string, JsonObject>;
  const createPath = Object.keys(paths).find((path) => paths[path]?.post);
  const resultPath = Object.keys(paths).find(
    (path) => paths[path]?.get && path.includes("{request_id}")
  );
  const components = (schema.components ?? {}) as JsonObject;
  const schemas = (components.schemas ?? {}) as JsonObject;
  const input = (schemas.Input ?? {}) as JsonObject;
  const properties = (input.properties ?? {}) as JsonObject;
  if (!createPath || !resultPath) {
    throw new Error("Live Atlas Cloud schema has no generation/result routes");
  }
  return { createPath, resultPath, inputFields: new Set(Object.keys(properties)) };
}

export function buildAtlasBody(
  args: Omit<AtlasGenerationArgs, "apiKey" | "output" | "timeout">,
  inputFields: Set<string>
): JsonObject {
  const body: JsonObject = { model: args.model, prompt: args.prompt };
  if (inputFields.has("duration")) body.duration = args.duration;
  if (inputFields.has("aspect_ratio")) body.aspect_ratio = args.aspectRatio;
  if (inputFields.has("resolution")) body.resolution = args.resolution;
  if (args.seed !== undefined && inputFields.has("seed")) body.seed = args.seed;
  return body;
}

function outputUrl(prediction: JsonObject): string | null {
  const data = dataOf(prediction);
  const outputs = data.outputs;
  if (Array.isArray(outputs) && typeof outputs[0] === "string") return outputs[0];
  if (typeof data.output === "string") return data.output;
  return null;
}

async function liveModelAndSchema(modelName: string): Promise<{
  model: AtlasModel;
  schema: AtlasSchemaInfo;
}> {
  const catalog = await readJson(await fetch(CATALOG_URL), "catalog");
  const model = findAtlasModel(catalog, modelName);
  const schemaDocument = await readJson(await fetch(model.schema!), "schema");
  return { model, schema: readAtlasSchema(schemaDocument) };
}

export async function getAtlasStatus(apiKey: string, modelName: string, requestId: string): Promise<JsonObject> {
  const { schema } = await liveModelAndSchema(modelName);
  const path = schema.resultPath.replace("{request_id}", encodeURIComponent(requestId));
  return readJson(
    await fetch(`${API_BASE}${path}`, { headers: { Authorization: `Bearer ${apiKey}` } }),
    "result"
  );
}

export async function generateWithAtlas(args: AtlasGenerationArgs): Promise<{
  requestId: string;
  output: string;
  metadata: string;
}> {
  const { schema } = await liveModelAndSchema(args.model);
  const body = buildAtlasBody(args, schema.inputFields);
  const authHeaders = { Authorization: `Bearer ${args.apiKey}` };

  // The paid generation POST is intentionally issued once and is never retried.
  const created = dataOf(
    await readJson(
      await fetch(`${API_BASE}${schema.createPath}`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      "create"
    )
  );
  const requestId = created.id ?? created.request_id;
  if (typeof requestId !== "string" || !requestId) {
    throw new Error("Atlas Cloud create returned no prediction id");
  }

  const started = Date.now();
  let delay = 3000;
  let completed: JsonObject | null = null;
  while (Date.now() - started <= args.timeout) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    process.stderr.write(".");
    const path = schema.resultPath.replace("{request_id}", encodeURIComponent(requestId));
    const prediction = await readJson(
      await fetch(`${API_BASE}${path}`, { headers: authHeaders }),
      "result"
    );
    const status = String(dataOf(prediction).status ?? "").toLowerCase();
    if (["completed", "succeeded", "success"].includes(status)) {
      completed = prediction;
      break;
    }
    if (["failed", "cancelled", "canceled"].includes(status)) {
      throw new Error(`Atlas Cloud task ended with status: ${status}`);
    }
    delay = Math.min(Math.round(delay * 1.5), 30000);
  }
  process.stderr.write("\n");
  if (!completed) throw new Error(`Atlas Cloud generation timed out (prediction id: ${requestId})`);

  const url = outputUrl(completed);
  if (!url) throw new Error("Atlas Cloud task completed without a video URL");
  const download = await fetch(url);
  if (!download.ok) throw new Error(`Atlas Cloud download ${download.status}: ${download.statusText}`);
  await mkdir(dirname(args.output), { recursive: true });
  await writeFile(args.output, Buffer.from(await download.arrayBuffer()));
  const metadata = `${args.output}.meta.json`;
  await writeFile(
    metadata,
    JSON.stringify(
      { provider: "atlascloud", requestId, model: args.model, createdAt: new Date().toISOString() },
      null,
      2
    )
  );
  return { requestId, output: args.output, metadata };
}
