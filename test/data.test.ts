import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { EntraScopesDataProvider } from "../src/data.js";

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
