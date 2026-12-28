import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRefetchProvider } from "../src/adapters/tagging/index.js";

const installed = async () => [
  { name: "qwen2.5-7b-instruct-1m:latest" },
  { name: "qwen3:8b" },
];
const LOCAL = "http://127.0.0.1:11434";

test("refetch provider: no --provider means the local Ollama, never the active or first remote", async () => {
  const out = await resolveRefetchProvider({
    providers: [{ id: "lmstudio", baseUrl: "https://api.example.com/v1" }],
    model: "qwen2.5-7b-instruct-1m",
    probeTags: installed,
  });
  assert.equal(out.provider.baseUrl, LOCAL);
  assert.equal(out.provider.id, "ollama");
  assert.equal(out.remote, false);
});

test("refetch provider: a configured remote provider is refused with its URL", async () => {
  await assert.rejects(
    () => resolveRefetchProvider({
      providers: [{ id: "lmstudio", baseUrl: "https://api.example.com/v1" }],
      wanted: "lmstudio",
      model: "qwen2.5-7b-instruct-1m",
      probeTags: installed,
    }),
    /api\.example\.com.*not loopback/is,
  );
});

test("refetch provider: --allow-remote is the explicit override and is reported as remote", async () => {
  const out = await resolveRefetchProvider({
    providers: [{ id: "lmstudio", baseUrl: "https://api.example.com/v1" }],
    wanted: "lmstudio",
    model: "qwen2.5-7b-instruct-1m",
    allowRemote: true,
    probeTags: installed,
  });
  assert.equal(out.remote, true);
});

test("refetch provider: an unknown --provider names the providers the config has", async () => {
  await assert.rejects(
    () => resolveRefetchProvider({
      providers: [{ id: "lmstudio", baseUrl: LOCAL }],
      wanted: "nope",
      model: "qwen2.5-7b-instruct-1m",
      probeTags: installed,
    }),
    /no provider "nope".*lmstudio/is,
  );
});

test("refetch provider: a model Ollama does not list is refused with the list", async () => {
  await assert.rejects(
    () => resolveRefetchProvider({
      providers: [],
      model: "missing-model",
      probeTags: installed,
    }),
    /missing-model.*not installed.*qwen2\.5-7b-instruct-1m:latest.*qwen3:8b/is,
  );
});

test("refetch provider: a -cloud model is refused as remote", async () => {
  await assert.rejects(
    () => resolveRefetchProvider({
      providers: [],
      model: "gpt-oss:120b-cloud",
      probeTags: async () => [{ name: "gpt-oss:120b-cloud", remote_host: "https://ollama.com" }],
    }),
    /remote/i,
  );
});

test("refetch provider: an entry carrying remote_host is refused even without -cloud", async () => {
  await assert.rejects(
    () => resolveRefetchProvider({
      providers: [],
      model: "qwen3:8b",
      probeTags: async () => [{ name: "qwen3:8b", remote_host: "https://ollama.com" }],
    }),
    /remote/i,
  );
});

test("refetch provider: a local installed model passes and keeps the name as given", async () => {
  const out = await resolveRefetchProvider({
    providers: [],
    model: "qwen3:8b",
    probeTags: installed,
  });
  assert.equal(out.model, "qwen3:8b");
  assert.equal(out.remote, false);
});
