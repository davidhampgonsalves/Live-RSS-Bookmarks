import { loadConfig } from "./config.js";
import RSSParser from "rss-parser";
import he from "he";

const DEFAULT_BOOKMARK_BAR_ID = "1";
const POLL_MINUTES = 20;

/**
 * Storage change
 * @typedef {Object} StorageChange
 * @property {import("./config.js").FeedConfig} [newValue]
 * @property {import("./config.js").FeedConfig} [oldValue]
 */

/**
 * Finds the bookmarks bar folder ID
 * @returns {Promise<string>}
 */
async function getBookmarksBarId() {
  const [root] = await chrome.bookmarks.getTree();
  const bar = root.children?.find((node) => node.folderType === "bookmarks-bar");
  return bar?.id ?? DEFAULT_BOOKMARK_BAR_ID;
}

/**
 * Initializes
 * @returns {Promise<void>}
 */
async function init() {
  const config = await loadConfig();

  console.log("using configuration", JSON.stringify(config));
  await updateFeeds(config);
}

/**
 * Polls each configured feed with a delay between each to reduce load all at once
 * @param {import("./config.js").FeedConfig} config
 * @returns {Promise<void>}
 */
async function updateFeeds(config) {
  for (const feed of config.feeds) {
    await updateFeedBookmarks(feed);
  }
}

/**
 * Deletes bookmarks folders removed from config
 * @param {StorageChange} config
 * @returns {Promise<void>}
 */
async function deleteRemovedFeedFolders(config) {
  console.log("calling delete");
  if (!config?.newValue || !config?.oldValue) return;

  const { newValue, oldValue } = config;
  console.log("iterating over", oldValue.feeds);
  for (const feed of oldValue.feeds) {
    // Skip delete if item exists in new config and old config
    if (newValue.feeds.find((newFeed) => newFeed.uuid === feed.uuid)) continue;

    const folderKey = feed.uuid + FOLDER_KEY_SUFFIX;
    const folderId = (await chrome.storage.local.get())[folderKey];
    console.log("removing folder", folderId);
    try {
      await chrome.bookmarks.removeTree(folderId);
    } catch (e) {
      console.error(`Failed to remove folder for "${feed.name}":`, e);
    }
  }
}

const FOLDER_KEY_SUFFIX = "_folder_id";

/**
 * Compares URLs after normalizing them the way Chrome stores bookmark URLs
 * @param {string} [a]
 * @param {string} [b]
 * @returns {boolean}
 */
function sameURL(a, b) {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/**
 * Finds or creates bookmarks folder by feed item
 * @param {import("./config.js").FeedItem} feed
 * @returns {Promise<string>} Folder ID
 */
async function findOrCreateFolder(feed) {
  const folderKey = feed.uuid + FOLDER_KEY_SUFFIX;
  let folderId = (await chrome.storage.local.get())[folderKey];
  console.log("findOrCreate folderID", folderId);
  if (folderId !== undefined)
    try {
      await chrome.bookmarks.get(folderId);
      return folderId;
    } catch {
      // folder does not exist so do not use this id
      folderId = undefined;
    }

  console.log("findOrCreate folderID not found, checking by name");
  // folder id check failed, check based on name + presence of the feed open bookmark
  const bookmarks = (await chrome.bookmarks.search({ title: feed.name }))
  for(const bk of bookmarks) {
    if(bk.url) continue; // skip non-folders

    const children = await chrome.bookmarks.getChildren(bk.id);
    const feedBookmark = children.find(bk => sameURL(bk.url, feed.url));
    if(children.length === 0 || feedBookmark) {
      await chrome.storage.local.set({ [folderKey]: bk.id });
      return bk.id;
    }
  }

  console.log("findOrCreate name not found, creating folder");
  // folder was not found, create folder
  const folder = await chrome.bookmarks.create({
    title: feed.name,
    parentId: await getBookmarksBarId(),
  });
  console.log(`setting folder for ${feed.uuid} to`, folder.id, "via", { [folderKey]: folder.id });
  await chrome.storage.local.set({ [folderKey]: folder.id });

  return folder.id;
}

/**
 * Updates feed item bookmarks
 * @param {import("./config.js").FeedItem} feed
 * @returns {Promise<void>}
 */
async function updateFeedBookmarks(feed) {
  console.log("updating", feed);
  const folderId = await findOrCreateFolder(feed);

  // fetch feed
  const parser = new RSSParser();
  let rss;
  try {
    const response = await fetch(feed.rssURL, { cache: "no-cache" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    rss = await parser.parseString(await response.text());
  } catch (e) {
    return console.error(`Failed to fetch "${feed.name}" (${feed.rssURL}):`, e);
  }

  // remove existing bookmarks
  const children = await chrome.bookmarks.getChildren(folderId);
  await Promise.all(children.map((c) => chrome.bookmarks.remove(c.id)));

  // create new bookmarks
  for (const item of rss.items) {
    await chrome.bookmarks.create({ title: he.decode(item.title), url: item.link, parentId: folderId });
  }

  await chrome.bookmarks.create({ title: `Open ${feed.name}`, url: feed.url, parentId: folderId });
}

let updateQueue = Promise.resolve();

/**
 * Runs updates one at a time so overlapping triggers do not duplicate bookmarks
 * @param {() => Promise<void>} task
 * @returns {Promise<void>}
 */
function enqueue(task) {
  updateQueue = updateQueue.then(task).catch((e) => console.error(e));
  return updateQueue;
}

chrome.storage.onChanged.addListener(({ config }, areaName) => {
  if (areaName !== "local" || !config) return;
  return enqueue(async () => {
    await deleteRemovedFeedFolders(config);
    if (config.newValue) await init();
  });
});

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === "poll") return enqueue(init);
});

chrome.runtime.onStartup.addListener(() => enqueue(init));

(async () => {
  if (!(await chrome.alarms.get("poll"))) {
    await chrome.alarms.create("poll", { periodInMinutes: POLL_MINUTES });
  }
  await enqueue(init);
})();
