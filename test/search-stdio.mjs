// Run after building both revisions: node test/search-stdio.mjs BASELINE_INDEX CANDIDATE_INDEX
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

const id = (n) => `f0000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const ids = Array.from({ length: 51 }, (_, i) => id(i + 1));
const resources = Array.from({ length: 101 }, (_, i) => ({
  resourceId: id(1000 + i),
  displayName: `Synthetic API ${String(i).padStart(3, "0")}`,
  identifierUris: [`https://api-${i}.example.test`],
}));
const [primary, secondary] = resources;
const read = "Synthetic.Read";
const redirect = "https://reply.example.test/α";
const apps = Object.fromEntries(ids.map((appId, i) => [appId, {
  name: i < 2 ? "Synthetic Shared" : `Synthetic Tenant ${i}`,
  foci: i < 2,
  public_client: i < 3,
  redirect_uris: i < 2 ? [redirect] : [],
  scopes: i === 0
    ? Object.fromEntries(resources.map(({ resourceId }, j) => [resourceId, j ? ["Synthetic.Other"] : [read]]))
    : { [primary.resourceId]: ["Synthetic.Other"], [secondary.resourceId]: [read] },
}]));
const sha = ["a".repeat(40), "b".repeat(40)];
const stamp = "2026-12-01T00:00:00.000Z";
const scopeUrl = "https://scopes.example.test/current";
const resourceUrl = "https://scopes.example.test/resources";

if (process.env.SYNTHETIC_STDIO_PRELOAD === "1") {
  // Intercept every source request at fetch, including the hardcoded history endpoints.
  const DateOriginal = Date;
  globalThis.Date = class extends DateOriginal {
    constructor(...args) { super(...(args.length ? args : [stamp])); }
    static now() { return DateOriginal.parse(stamp); }
  };
  globalThis.fetch = async (url) => {
    let body;
    if (url === scopeUrl) body = { apps };
    else if (url === resourceUrl) body = resources;
    else if (url.startsWith("https://api.github.com/repos/dirkjanm/ROADtools/commits?")) {
      body = [...sha].reverse().map((value) => ({
        sha: value,
        html_url: `https://scopes.example.test/revisions/${value}`,
        commit: { committer: { date: stamp } },
      }));
    } else if (url.startsWith("https://raw.githubusercontent.com/dirkjanm/ROADtools/")) {
      const ref = new URL(url).pathname.split("/")[3];
      if (ref === sha[0]) body = { apps: {} };
      if (ref === sha[1]) body = { apps };
    }
    assert.notEqual(body, undefined, `Unexpected synthetic source: ${url}`);
    return Response.json(body);
  };
} else {
  const [baseline, candidate] = process.argv.slice(2);
  assert.ok(baseline && candidate, "Pass baseline and candidate index.js paths");
  for (const [task, spec] of Object.entries({
    "search → exact": ["search", "detail"],
    "ambiguous list": ["search"],
    "search pagination": ["searchPages"],
    "grant pagination": ["detail"],
    "intersecting filters": ["intersection"],
    "status/revision": ["status", "history"],
  })) {
    const before = await run(baseline, spec);
    const defaults = await run(candidate, spec);
    const compact = await run(candidate, spec, true);
    assert.deepEqual(defaults.results, before.results, task);
    for (const [label, data] of Object.entries({ baseline: before, defaults, compact })) {
      console.log(JSON.stringify({ scenario: task, label, ...data.metrics }));
    }
  }
  console.error("All default tool-result frames byte-identical; every successful call verified text/structured parity.");
}

async function run(entry, spec, compact = false) {
  const cache = await mkdtemp(join(process.env.TMPDIR ?? "/tmp", "search-stdio-"));
  const child = spawn(process.execPath, ["--import", import.meta.url, resolve(entry)], {
    env: {
      SYNTHETIC_STDIO_PRELOAD: "1",
      ENTRASCOPES_SCOPES_URL: scopeUrl,
      ENTRASCOPES_RESOURCES_URL: resourceUrl,
      ENTRASCOPES_CACHE_DIR: cache,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = new Promise((done) => child.once("close", done));
  const timeout = setTimeout(() => child.kill(), 10_000);
  let pending = Buffer.alloc(0);
  const chunks = child.stdout[Symbol.asyncIterator]();
  const results = [];
  const metrics = { discovery: [0, 0], task: [0, 0], total: [0, 0], calls: 0, pages: 0, retries: 0 };
  let serial = 0;
  async function rpc(method, params, bucket, notification = false) {
    const request = JSON.stringify({
      jsonrpc: "2.0", ...(notification ? {} : { id: ++serial }), method, params,
    }) + "\n";
    metrics[bucket][0] += Buffer.byteLength(request);
    child.stdin.write(request);
    if (notification) return;
    while (!pending.includes(10)) {
      const { value, done } = await chunks.next();
      assert.equal(done, false, `Unexpected EOF for ${method}`);
      pending = Buffer.concat([pending, value]);
    }
    const end = pending.indexOf(10) + 1;
    const frame = pending.subarray(0, end);
    pending = pending.subarray(end);
    metrics[bucket][1] += frame.length;
    const response = JSON.parse(frame);
    assert.equal(response.id, serial);
    assert.equal(response.error, undefined);
    if (bucket === "task") results.push(frame);
    return response.result;
  }
  async function call(name, args) {
    metrics.calls++;
    const result = await rpc("tools/call", { name, arguments: args }, "task");
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    return result.structuredContent;
  }
  async function page(name, args, key, limit, pageSizes, check = () => {}) {
    const expectedTotal = pageSizes.reduce((sum, size) => sum + size, 0);
    let offset = 0;
    const rows = [];
    for (const size of pageSizes) {
      const page = await call(name, { ...args, limit, offset });
      metrics.pages++;
      check(page);
      assert.equal(page.offset, offset);
      assert.equal(page[key].length, size);
      rows.push(...page[key]);
      offset = page.nextOffset;
      assert.equal(offset, rows.length < expectedTotal ? rows.length : null);
      assert.equal(page.truncated, offset !== null);
      assert.equal(page.data.scopesUrl, scopeUrl);
      assert.equal(page.data.fetchedAt, stamp);
    }
    return rows;
  }
  const search = "search_entra_applications";
  const detail = "get_entra_application";
  const projection = compact ? { compact } : {};
  try {
    await rpc("initialize", {
      protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "wire-test", version: "1" },
    }, "discovery");
    await rpc("notifications/initialized", {}, "discovery", true);
    const listing = await rpc("tools/list", {}, "discovery");
    assert.equal(listing.tools.find(({ name }) => name === search).inputSchema.properties.compact?.type,
      entry === process.argv[2] ? undefined : "boolean");
    let selected;
    for (const step of spec) {
      if (step === "search") {
        const rows = await page(search, { query: "Shared", ...projection }, "applications", 50, [2]);
        assert.deepEqual(rows.map(({ appId, name, foci, publicClient }) => [appId, name, foci, publicClient]),
          ids.slice(0, 2).map((appId) => [appId, "Synthetic Shared", true, true]));
        assert.equal("matchingGrants" in rows[0], !compact);
        selected = rows[0].appId;
      } else if (step === "searchPages") {
        const rows = await page(search, { query: "Synthetic", ...projection }, "applications", 50, [50, 1]);
        assert.deepEqual(rows.map(({ appId }) => appId), Object.keys(apps).sort((a, b) =>
          apps[a].name.localeCompare(apps[b].name)));
      } else if (step === "detail") {
        const appId = selected ?? ids[0];
        const rows = await page(detail, { app_id: appId }, "grants", 100, [100, 1], (page) => {
          assert.equal(page.appId, appId);
          assert.equal(page.totalResourceCount, 101);
          assert.equal(page.redirectUriCount, 1);
          assert.equal("redirectUris" in page, false);
        });
        assert.deepEqual(rows.map(({ resourceId }) => resourceId), resources.map(({ resourceId }) => resourceId));
        assert.deepEqual(rows[0], { resourceId: primary.resourceId, resourceName: primary.displayName,
          resourceAliases: primary.identifierUris, scopes: [read] });
      } else if (step === "intersection") {
        const rows = await page(search, {
          query: "Shared", scope: read, resource: primary.identifierUris[0], foci: true,
          public_client: true, redirect_uri: "reply.example.test", ...projection,
        }, "applications", 50, [1]);
        assert.equal(rows[0].appId, ids[0]);
        assert.equal(rows[0].totalMatchingResourceCount, 1);
        assert.deepEqual(rows[0].matchingGrants, [{ resourceId: primary.resourceId,
          resourceName: primary.displayName, resourceAliases: primary.identifierUris, scopes: [read] }]);
        assert.deepEqual(rows[0].matchingRedirectUris, [redirect]);
      } else if (step === "status") {
        const status = await call("get_entrascopes_data_status", {});
        assert.deepEqual([status.applicationCount, status.grantCount, status.fetchedAt, status.origin,
          status.scopesUrl, status.resourcesUrl], [51, 201, stamp, "remote", scopeUrl, resourceUrl]);
      } else if (step === "history") {
        const history = await call("compare_entrascopes_scope_history", { app_id: ids[0], scope: read });
        assert.deepEqual([history.comparison.base.sha, history.comparison.head.sha], sha);
        assert.deepEqual(history.changes.map(({ appId, resourceId, scope, change }) =>
          [appId, resourceId, scope, change]), [[ids[0], primary.resourceId, read, "added"]]);
      }
    }
    metrics.total = metrics.discovery.map((bytes, i) => bytes + metrics.task[i]);
    return { results, metrics };
  } finally {
    child.stdin.end();
    await closed;
    clearTimeout(timeout);
    await rm(cache, { recursive: true, force: true });
  }
}
