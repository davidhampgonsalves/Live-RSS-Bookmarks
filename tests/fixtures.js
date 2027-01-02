const { test: base, expect, chromium } = require("@playwright/test");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const EXTENSION_PATH = path.join(__dirname, "..");

const escapeXML = (text) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const rssDocument = (items) => `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Feed</title>
${items.map((item) => `<item><title>${escapeXML(item.title)}</title><link>${item.link}</link></item>`).join("\n")}
</channel></rss>`;

class FeedServer {
  constructor() {
    this.routes = new Map();
    this.hits = new Map();
    this.server = http.createServer((req, res) => {
      const route = this.routes.get(req.url);
      this.hits.set(req.url, (this.hits.get(req.url) || 0) + 1);
      if (!route) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(route.status, { "content-type": route.type, "cache-control": "max-age=3600" });
      res.end(route.body);
    });
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
  }

  url(path) {
    return this.origin + path;
  }

  feed(path, items, { status = 200 } = {}) {
    this.routes.set(path, { status, type: "application/rss+xml", body: rssDocument(items) });
  }

  fail(path, status = 500) {
    this.routes.set(path, { status, type: "text/plain", body: "error" });
  }

  page(path, html) {
    this.routes.set(path, { status: 200, type: "text/html", body: html });
  }

  hitCount(path) {
    return this.hits.get(path) || 0;
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(resolve));
  }
}

class Extension {
  constructor(profileDir) {
    this.profileDir = profileDir;
  }

  async launch() {
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      channel: "chromium",
      args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
    });
    const worker = await this.worker();
    this.extensionId = new URL(worker.url()).host;
  }

  async restart() {
    await this.context.close();
    await this.launch();
  }

  async worker() {
    return this.context.serviceWorkers()[0] || this.context.waitForEvent("serviceworker");
  }

  async run(fn, arg) {
    return (await this.worker()).evaluate(fn, arg);
  }

  extensionURL(path) {
    return `chrome-extension://${this.extensionId}/${path}`;
  }

  async bookmarkFolders(location = "bookmarks-bar") {
    return this.run(async (folderType) => {
      const [root] = await chrome.bookmarks.getTree();
      const parent = root.children.find((node) => node.folderType === folderType);
      return (parent.children || [])
        .filter((node) => !node.url)
        .map((folder) => ({
          title: folder.title,
          bookmarks: (folder.children || []).map(({ title, url }) => ({ title, url })),
        }));
    }, location);
  }

  async feedFolderNodes(name) {
    return this.run(async (title) => {
      const folders = (await chrome.bookmarks.search({ title })).filter((node) => !node.url);
      return Promise.all(
        folders.map(async (folder) => ({
          id: folder.id,
          children: (await chrome.bookmarks.getChildren(folder.id)).map(({ id, title, url }) => ({ id, title, url })),
        }))
      );
    }, name);
  }

  async firePollAlarm() {
    await this.run(() => chrome.alarms.create("poll", { when: Date.now() }));
  }

  async addFeedInOptions(feed) {
    const page = await this.context.newPage();
    await page.goto(this.extensionURL("html/options.html"));
    const rows = page.locator(".feed:not(.feed-template)");
    await expect(rows.first()).toBeVisible();
    let row = rows.last();
    if (await row.locator("input[name$='.rssURL']").inputValue()) {
      await page.click("#add");
      row = rows.last();
    }
    await row.locator("input[name$='.name']").fill(feed.name);
    await row.locator("input[name$='.rssURL']").fill(feed.rssURL);
    await row.locator("input[name$='.url']").fill(feed.url);
    await page.click("#save");
    await expect(page.locator("#save")).toContainText("Saved");
    await page.close();
  }

  async openPopupFor(pageURL) {
    const site = await this.context.newPage();
    await site.goto(pageURL);
    const tabId = await this.run(
      async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url).id,
      site.url()
    );
    const popup = await this.context.newPage();
    await popup.addInitScript((id) => {
      chrome.tabs.query = async () => [await chrome.tabs.get(id)];
    }, tabId);
    await popup.goto(this.extensionURL("html/popup.html"));
    return popup;
  }
}

const test = base.extend({
  server: async ({}, use) => {
    const server = new FeedServer();
    await server.start();
    await use(server);
    await server.stop();
  },
  extension: async ({ server }, use) => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "live-rss-"));
    const extension = new Extension(profileDir);
    await extension.launch();
    await use(extension);
    await extension.context.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  },
});

module.exports = { test, expect };
