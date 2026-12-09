import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmniRuntimeHttpRegistry } from "@/runtime/http/routes";
import { createOmniHttpRegistry } from "@/runtime/http/registry";
import { __resetNamedEventsForTests, getNamedEventsSince } from "@/server/events/named-events";
import { resetSitePreviewsForTests, rewriteRootRelativeUrls } from "@/server/fs/site-preview";

let scratch: string;
let root: string;

function write(relativePath: string, content: string) {
  const target = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "omni-site-preview-"));
  root = path.join(scratch, "project");
  fs.mkdirSync(root);
  vi.stubEnv("OMNIHARNESS_FS_ROOTS", scratch);
  __resetNamedEventsForTests();
  resetSitePreviewsForTests();
  write("site/dist/challenge/index.html", '<link rel="stylesheet" href="home.css"><script src="how/how.js"></script><a href="/challenge/how/">Explainer</a><a href="//cdn.example/x">cdn</a>');
  write("site/dist/challenge/home.css", "body { background: url('/img/bg.png'); }");
  write("site/dist/challenge/how/how.js", "console.log('how');");
  write("site/dist/challenge/how/index.html", "<p>explainer</p>");
  write("site/dist/.env", "SECRET=1");
  write("site/secret.txt", "outside the site root");
  write("docs/report.html", '<img src="../assets/a.svg">');
  write("assets/a.svg", "<svg></svg>");
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const registry = createOmniRuntimeHttpRegistry();

async function createPreview(file: string) {
  const response = await registry.handle(new Request("http://localhost/api/fs/site-preview", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ root, file }),
  }), { surface: "test" });
  return response;
}

function get(urlPath: string) {
  return registry.handle(new Request(`http://localhost${urlPath}`), { surface: "test" });
}

describe("site preview", () => {
  it("serves the page with its sibling assets from the nearest site folder", async () => {
    const created = await createPreview("site/dist/challenge/index.html");
    expect(created.status).toBe(200);
    const { path: pagePath } = await created.json() as { path: string };
    expect(pagePath).toMatch(/^\/api\/preview\/[\w-]{32}\/challenge\/index\.html$/);
    const prefix = pagePath.replace(/challenge\/index\.html$/, "");

    const page = await get(pagePath);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(page.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(page.headers.get("content-security-policy")).not.toContain("allow-same-origin");
    const html = await page.text();
    expect(html).toContain(`href="${prefix}challenge/how/"`);
    expect(html).toContain('href="//cdn.example/x"');
    expect(html).toContain('href="home.css"');

    const css = await get(`${prefix}challenge/home.css`);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(await css.text()).toContain(`url('${prefix}img/bg.png')`);

    const script = await get(`${prefix}challenge/how/how.js`);
    expect(script.status).toBe(200);
    expect(script.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(script.headers.get("access-control-allow-origin")).toBe("*");

    expect(getNamedEventsSince(0).events.map(({ event }) => event.kind)).toContain("filesystem.site_preview_created");
  });

  it("redirects folders to a trailing slash and serves their index page", async () => {
    const { path: pagePath } = await (await createPreview("site/dist/challenge/index.html")).json() as { path: string };
    const prefix = pagePath.replace(/challenge\/index\.html$/, "");
    const redirect = await get(`${prefix}challenge/how`);
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("location")).toBe(`${prefix}challenge/how/`);
    const index = await get(`${prefix}challenge/how/`);
    expect(await index.text()).toBe("<p>explainer</p>");
  });

  it("keeps hidden files and paths outside the site folder private", async () => {
    const { path: pagePath } = await (await createPreview("site/dist/challenge/index.html")).json() as { path: string };
    const prefix = pagePath.replace(/challenge\/index\.html$/, "");
    expect((await get(`${prefix}.env`)).status).toBe(404);
    expect((await get(`${prefix}..%2Fsecret.txt`)).status).toBe(404);
    expect((await get(`${prefix}%2E%2E/secret.txt`)).status).toBe(404);
  });

  it("falls back to the project root so parent-relative assets load", async () => {
    const { path: pagePath } = await (await createPreview("docs/report.html")).json() as { path: string };
    expect(pagePath).toMatch(/\/docs\/report\.html$/);
    const asset = await get(pagePath.replace(/docs\/report\.html$/, "assets/a.svg"));
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/svg+xml");
  });

  it("reuses one token per site folder", async () => {
    const first = await (await createPreview("site/dist/challenge/index.html")).json() as { path: string };
    const second = await (await createPreview("site/dist/challenge/how/index.html")).json() as { path: string };
    expect(first.path.split("/")[3]).toBe(second.path.split("/")[3]);
  });

  it("refuses non-HTML files and unknown tokens", async () => {
    const refused = await createPreview("site/dist/challenge/home.css");
    expect(refused.status).toBe(400);
    expect(getNamedEventsSince(0).events.map(({ event }) => event.kind)).toContain("filesystem.site_preview_failed");

    const expired = await get("/api/preview/not-a-token/index.html");
    expect(expired.status).toBe(404);
    expect(await expired.text()).toMatch(/expired/);
    expect(getNamedEventsSince(0).events.map(({ event }) => event.kind)).toContain("filesystem.site_preview_expired");
  });
});

describe("rewriteRootRelativeUrls", () => {
  it("rewrites root-relative attributes and CSS urls but not protocol-relative ones", () => {
    expect(rewriteRootRelativeUrls(`<img src='/a.png'><a href="//x.test/">x</a><div style="background:url(/b.png)">`, "html", "/p/"))
      .toBe(`<img src='/p/a.png'><a href="//x.test/">x</a><div style="background:url(/p/b.png)">`);
  });
});

describe("registry rest parameters", () => {
  it("matches a trailing :name* part against zero or more segments", async () => {
    const seen: Array<Record<string, string> | undefined> = [];
    const restRegistry = createOmniHttpRegistry().route("GET", "/files/:id/:rest*", (_request, context) => {
      seen.push(context.params);
      return new Response("ok");
    });
    await restRegistry.handle(new Request("http://localhost/files/a/b/c%20d"), { surface: "test" });
    await restRegistry.handle(new Request("http://localhost/files/a"), { surface: "test" });
    expect(seen).toEqual([{ id: "a", rest: "b/c d" }, { id: "a", rest: "" }]);
    expect((await restRegistry.handle(new Request("http://localhost/files"), { surface: "test" })).status).toBe(404);
  });
});
