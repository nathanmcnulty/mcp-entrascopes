import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { EntraScopesDataProvider } from "../src/data.js";

test("publishes a complete replacement while a reader holds the previous cache open", async () => {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? ".", "snapshot-cache-"));
  try {
    const cacheFile = join(directory, "datasets.json");
    const previous = JSON.stringify({
      version: 1,
      fetchedAt: "2000-01-01T00:00:00.000Z",
      scopesData: { apps: { previous: { name: "Previous App" } } },
      resourcesData: [],
    });
    await writeFile(cacheFile, previous);
    const reader = await open(cacheFile, "r");
    try {
      const dataModule = new URL("../src/data.js", import.meta.url);
      await promisify(execFile)(process.execPath, [
        "--input-type=module",
        "--eval",
        `
          import { EntraScopesDataProvider } from ${JSON.stringify(dataModule.href)};
          const provider = new EntraScopesDataProvider({
            cacheFile: process.argv[1],
            scopesUrl: "https://fixtures.example.test/scopes",
            resourcesUrl: "https://fixtures.example.test/resources",
            fetcher: async (url) => Response.json(url.endsWith("/scopes")
              ? { apps: { refreshed: { name: "Refreshed App" } } }
              : []),
          });
          const snapshot = await provider.getSnapshot();
          if (snapshot.origin !== "remote") throw new Error("Expected a remote snapshot");
        `,
        cacheFile,
      ], { timeout: 10_000 });
      assert.equal(await reader.readFile("utf8"), previous);
      const published = JSON.parse(await readFile(cacheFile, "utf8"));
      assert.ok(Date.parse(published.fetchedAt) > Date.parse("2000-01-01T00:00:00.000Z"));
      assert.equal(published.version, 1);
      assert.deepEqual(published.scopesData, { apps: { refreshed: { name: "Refreshed App" } } });
      assert.deepEqual(published.resourcesData, []);
      assert.deepEqual(await readdir(directory), ["datasets.json"]);
    } finally {
      await reader.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("refreshes a fresh cache with malformed datasets", async (t) => {
  const scopesUrl = "https://fixtures.example.test/scopes";
  const resourcesUrl = "https://fixtures.example.test/resources";
  const scopesData = { apps: { "fixture-app": { name: "Fixture App" } } };
  const resourcesData: unknown[] = [];

  for (const [label, invalidData] of [
    ["scopes", { scopesData: { apps: [] } }],
    ["resources", { resourcesData: {} }],
    ["resource alias lookup", {
      resourcesData: [{ resourceId: "constructor", displayName: "Fixture Resource" }],
    }],
  ] as const) {
    await t.test(label, async () => {
      const directory = await mkdtemp(join(process.env.TMPDIR ?? ".", "snapshot-cache-"));
      try {
        const cacheFile = join(directory, "datasets.json");
        await writeFile(cacheFile, JSON.stringify({
          version: 1,
          fetchedAt: new Date().toISOString(),
          scopesData,
          resourcesData,
          ...invalidData,
        }));

        const requests: string[] = [];
        const provider = new EntraScopesDataProvider({
          cacheFile,
          scopesUrl,
          resourcesUrl,
          cacheTtlMs: 3_600_000,
          fetcher: async (input) => {
            requests.push(String(input));
            if (input === scopesUrl) return Response.json(scopesData);
            if (input === resourcesUrl) return Response.json(resourcesData);
            throw new Error(`Unexpected fixture URL: ${String(input)}`);
          },
        });

        const snapshot = await provider.getSnapshot();
        assert.equal(snapshot.origin, "remote");
        assert.deepEqual(snapshot.applications.map(({ appId }) => appId), ["fixture-app"]);
        assert.deepEqual(requests, [scopesUrl, resourcesUrl]);
        const repaired = JSON.parse(await readFile(cacheFile, "utf8"));
        assert.deepEqual(repaired.scopesData, scopesData);
        assert.deepEqual(repaired.resourcesData, resourcesData);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }
});

test("concurrent forced refreshes share one snapshot and disk write", async () => {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? ".", "snapshot-cache-"));
  try {
    const cacheFile = join(directory, "datasets.json");
    const scopesUrl = "https://fixtures.example.test/scopes";
    const resourcesUrl = "https://fixtures.example.test/resources";
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let finishReply!: (response: Response) => void;
    const reply = new Promise<Response>((resolve) => { finishReply = resolve; });
    let scopeRequests = 0;
    let scopeUnavailable = false;
    const provider = new EntraScopesDataProvider({
      cacheFile,
      scopesUrl,
      resourcesUrl,
      fetcher: async (input) => {
        if (input === scopesUrl) {
          scopeRequests++;
          if (scopeUnavailable) return new Response(null, { status: 503 });
          markStarted();
          return (await reply).clone();
        }
        if (input === resourcesUrl) return Response.json([]);
        throw new Error(`Unexpected fixture URL: ${String(input)}`);
      },
    });

    const first = provider.getSnapshot(true);
    await started;
    const second = provider.getSnapshot(true);
    const scopesData = { apps: { "fixture-app": { name: "Refreshed App" } } };
    finishReply(Response.json(scopesData));
    const [firstResult, secondResult] = await Promise.all([first, second]);

    assert.equal(scopeRequests, 1);
    assert.strictEqual(secondResult, firstResult);
    assert.strictEqual(await provider.getSnapshot(), firstResult);
    const cached = JSON.parse(await readFile(cacheFile, "utf8"));
    assert.deepEqual(cached.scopesData, scopesData);

    scopeUnavailable = true;
    const stale = await provider.getSnapshot(true);
    assert.equal(stale.origin, "cache-stale");
    assert.equal(stale.fetchedAt, firstResult.fetchedAt);
    assert.deepEqual(stale.applications, firstResult.applications);
    assert.equal(scopeRequests, 2);
    assert.deepEqual(JSON.parse(await readFile(cacheFile, "utf8")), cached);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed resource enrichment preserves fresh scopes and cached names", async () => {
  const directory = await mkdtemp(join(process.env.TMPDIR ?? ".", "snapshot-cache-"));
  try {
    const cacheFile = join(directory, "datasets.json");
    const scopesUrl = "https://fixtures.example.test/scopes";
    const resourcesUrl = "https://fixtures.example.test/resources";
    const resourcesData = [{ resourceId: "fixture-resource", displayName: "Fixture API" }];
    const scopesData = {
      apps: { "fixture-app": { scopes: { "fixture-resource": ["Fixture.New"] } } },
    };
    await writeFile(cacheFile, JSON.stringify({
      version: 1,
      fetchedAt: "2026-01-01T00:00:00.000Z",
      scopesData: { apps: {} },
      resourcesData,
    }));
    const provider = new EntraScopesDataProvider({
      cacheFile,
      scopesUrl,
      resourcesUrl,
      fetcher: async (input) => {
        if (input === scopesUrl) return Response.json(scopesData);
        if (input === resourcesUrl) return Response.json({ invalid: "expected an array" });
        throw new Error(`Unexpected fixture URL: ${String(input)}`);
      },
    });

    const snapshot = await provider.getSnapshot(true);
    assert.equal(snapshot.origin, "remote");
    assert.equal(snapshot.applications[0]?.grants[0]?.resourceName, "Fixture API");
    assert.deepEqual(snapshot.applications[0]?.grants[0]?.scopes, ["Fixture.New"]);
    const cached = JSON.parse(await readFile(cacheFile, "utf8"));
    assert.deepEqual(cached.scopesData, scopesData);
    assert.deepEqual(cached.resourcesData, resourcesData);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
