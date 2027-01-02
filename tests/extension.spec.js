const { test, expect } = require("./fixtures");

const ITEMS = [
  { title: "Fish & Chips", link: "https://example.com/posts/1" },
  { title: "Second post", link: "https://example.com/posts/2" },
];

const feedFor = (server, name = "Example") => ({
  name,
  rssURL: server.url("/feed.xml"),
  url: server.origin,
});

const expectedFolder = (feed, items) => ({
  title: feed.name,
  bookmarks: [
    ...items.map(({ title, link }) => ({ title, url: link })),
    { title: `Open ${feed.name}`, url: new URL(feed.url).href },
  ],
});

test.describe("feed folders", () => {
  test("creates a folder on the bookmarks bar for a feed added in options", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);

    await extension.addFeedInOptions(feed);

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
  });

  test("schedules a recurring poll", async ({ extension }) => {
    const alarm = await extension.run(() => chrome.alarms.get("poll"));
    expect(alarm.periodInMinutes).toBe(20);
  });

  test("replaces the folder's bookmarks when the poll alarm fires", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);

    const updated = [{ title: "Newest post", link: "https://example.com/posts/3" }, ...ITEMS];
    server.feed("/feed.xml", updated);
    await extension.firePollAlarm();

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, updated)]);
  });

  test("refreshes feeds when the browser starts", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);

    const updated = [{ title: "Posted while closed", link: "https://example.com/posts/4" }];
    server.feed("/feed.xml", updated);
    await extension.restart();

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, updated)]);
  });

  test("keeps the existing bookmarks when the feed fails to load", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);

    server.fail("/feed.xml");
    const hits = server.hitCount("/feed.xml");
    await extension.firePollAlarm();
    await expect.poll(() => server.hitCount("/feed.xml")).toBeGreaterThan(hits);

    expect(await extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
  });

  test("keeps updating a folder the user moved elsewhere", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);

    await extension.run(async (name) => {
      const [root] = await chrome.bookmarks.getTree();
      const other = root.children.find((node) => node.folderType === "other");
      const [folder] = await chrome.bookmarks.search({ title: name });
      await chrome.bookmarks.move(folder.id, { parentId: other.id });
    }, feed.name);

    const updated = [{ title: "After the move", link: "https://example.com/posts/5" }];
    server.feed("/feed.xml", updated);
    await extension.firePollAlarm();

    await expect.poll(() => extension.bookmarkFolders("other")).toEqual([expectedFolder(feed, updated)]);
    expect(await extension.bookmarkFolders()).toEqual([]);
  });

  test("removes the folder when the feed is deleted in options", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    server.feed("/other.xml", ITEMS);
    const kept = { name: "Kept", rssURL: server.url("/other.xml"), url: server.origin };
    const removed = feedFor(server, "Removed");
    await extension.addFeedInOptions(kept);
    await extension.addFeedInOptions(removed);
    await expect.poll(async () => (await extension.bookmarkFolders()).map((f) => f.title)).toEqual(["Kept", "Removed"]);

    const page = await extension.context.newPage();
    await page.goto(extension.extensionURL("html/options.html"));
    const rows = page.locator(".feed:not(.feed-template)");
    await expect(rows).toHaveCount(2);
    const names = await rows.locator("input[name$='.name']").evaluateAll((inputs) => inputs.map((i) => i.value));
    await rows.nth(names.indexOf("Removed")).locator(".delete").click();
    await page.click("#save");

    await expect.poll(async () => (await extension.bookmarkFolders()).map((f) => f.title)).toEqual(["Kept"]);
  });
});

test.describe("storage", () => {
  test("shares the feed list through sync and keeps folder IDs on this machine", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(async () => (await extension.bookmarkFolders()).length).toBe(1);

    const synced = await extension.run(() => chrome.storage.sync.get());
    expect(Object.keys(synced)).toEqual(["config"]);
    expect(synced.config.feeds).toEqual([expect.objectContaining({ name: feed.name, rssURL: feed.rssURL })]);
    const local = await extension.run(() => chrome.storage.local.get());
    expect(Object.keys(local)).toEqual([`${synced.config.feeds[0].uuid}_folder_id`]);
  });

  test("ignores a folder ID synced by an older version from another machine", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);

    const unrelated = { title: "Recipes", bookmarks: [{ title: "Soup", url: "https://example.com/soup" }] };
    await extension.run(async ({ title, bookmarks }) => {
      const [root] = await chrome.bookmarks.getTree();
      const bar = root.children.find((node) => node.folderType === "bookmarks-bar");
      const folder = await chrome.bookmarks.create({ parentId: bar.id, title });
      for (const bookmark of bookmarks) await chrome.bookmarks.create({ parentId: folder.id, ...bookmark });
      const { config } = await chrome.storage.sync.get("config");
      await chrome.storage.local.clear();
      await chrome.storage.sync.set({ [`${config.feeds[0].uuid}_folder_id`]: folder.id });
    }, unrelated);

    const updated = [{ title: "After upgrade", link: "https://example.com/posts/6" }];
    server.feed("/feed.xml", updated);
    await extension.restart();

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, updated), unrelated]);
  });
});

test.describe("toolbar popup", () => {
  test("lists a feed linked from the page and subscribes to it", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    server.page(
      "/",
      `<html><head><title>Example Blog</title>
      <link rel="alternate" type="application/rss+xml" title="Example RSS" href="/feed.xml">
      </head><body></body></html>`
    );

    const popup = await extension.openPopupFor(server.url("/"));
    const item = popup.locator("#feeds li");
    await expect(item).toHaveCount(1);
    await expect(item).toContainText("Example RSS");
    await expect(item).toContainText(server.url("/feed.xml"));

    await item.getByRole("button", { name: "Add" }).click();
    await expect(item.getByRole("button")).toHaveText("Added");

    const feed = { name: "Example RSS", rssURL: server.url("/feed.xml"), url: server.origin };
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
  });

  test("finds a feed at a common path when the page does not link one", async ({ extension, server }) => {
    server.feed("/atom.xml", ITEMS);
    server.page("/", "<html><head><title>Quiet Site</title></head><body></body></html>");

    const popup = await extension.openPopupFor(server.url("/"));

    await expect(popup.locator("#feeds li")).toHaveCount(1);
    await expect(popup.locator("#feeds li")).toContainText(server.url("/atom.xml"));
  });

  test("shows an already subscribed feed as added", async ({ extension, server }) => {
    server.feed("/feed.xml", ITEMS);
    server.page("/", `<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head></html>`);
    await extension.addFeedInOptions(feedFor(server));

    const popup = await extension.openPopupFor(server.url("/"));

    await expect(popup.locator("#feeds li button")).toHaveText("Added");
    await expect(popup.locator("#feeds li button")).toBeDisabled();
  });

  test("says so when the page has no feed", async ({ extension, server }) => {
    server.page("/", "<html><head><title>Nothing</title></head><body></body></html>");

    const popup = await extension.openPopupFor(server.url("/"));

    await expect(popup.locator("#status")).toContainText("No feeds found");
  });
});

test.describe("bookmark sync", () => {
  async function subscribe(extension, server) {
    server.feed("/feed.xml", ITEMS);
    const feed = feedFor(server);
    await extension.addFeedInOptions(feed);
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
    const [folder] = await extension.feedFolderNodes(feed.name);
    return { feed, folder };
  }

  test("leaves unchanged bookmarks alone when refreshing", async ({ extension, server }) => {
    const { feed, folder } = await subscribe(extension, server);

    const updated = [{ title: "Newest post", link: "https://example.com/posts/3" }, ...ITEMS];
    server.feed("/feed.xml", updated);
    await extension.firePollAlarm();
    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, updated)]);

    const [after] = await extension.feedFolderNodes(feed.name);
    expect(after.id).toBe(folder.id);
    const idsByURL = (children) => Object.fromEntries(children.map((child) => [child.url, child.id]));
    expect(idsByURL(after.children)).toMatchObject(idsByURL(folder.children));
  });

  test("removes a duplicate post that arrives from another install, keeping the original", async ({ extension, server }) => {
    const { feed, folder } = await subscribe(extension, server);
    const original = folder.children[0];

    await extension.run(
      ({ parentId, title, url }) => chrome.bookmarks.create({ parentId, title, url }),
      { parentId: folder.id, title: original.title, url: original.url }
    );

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
    const [after] = await extension.feedFolderNodes(feed.name);
    expect(after.children[0].id).toBe(original.id);
  });

  test("removes a duplicate folder that arrives from another install, keeping the original", async ({ extension, server }) => {
    const { feed, folder } = await subscribe(extension, server);

    await extension.run(
      async ({ name, bookmarks }) => {
        const [root] = await chrome.bookmarks.getTree();
        const bar = root.children.find((node) => node.folderType === "bookmarks-bar");
        const copy = await chrome.bookmarks.create({ parentId: bar.id, title: name });
        for (const bookmark of bookmarks) await chrome.bookmarks.create({ parentId: copy.id, ...bookmark });
      },
      { name: feed.name, bookmarks: expectedFolder(feed, ITEMS).bookmarks }
    );

    await expect.poll(async () => (await extension.feedFolderNodes(feed.name)).map((f) => f.id)).toEqual([folder.id]);
    expect(await extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
  });

  test("adds a post the feed lists twice only once", async ({ extension, server }) => {
    server.feed("/feed.xml", [...ITEMS, ITEMS[0]]);
    const feed = feedFor(server);

    await extension.addFeedInOptions(feed);

    await expect.poll(() => extension.bookmarkFolders()).toEqual([expectedFolder(feed, ITEMS)]);
  });
});
