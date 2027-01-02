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
 * Normalizes a URL the way Chrome stores bookmark URLs
 * @param {string} [url]
 * @returns {string | null}
 */
function normalizeURL(url) {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

/**
 * Orders bookmarks so every install picks the same copy to keep
 * @param {chrome.bookmarks.BookmarkTreeNode} a
 * @param {chrome.bookmarks.BookmarkTreeNode} b
 * @returns {number}
 */
function oldestFirst(a, b) {
  return (a.dateAdded ?? 0) - (b.dateAdded ?? 0) || Number(a.id) - Number(b.id);
}

/**
 * Finds every folder that holds the given feed's bookmarks
 * @param {import("./config.js").FeedItem} feed
 * @returns {Promise<chrome.bookmarks.BookmarkTreeNode[]>}
 */
async function findFeedFolders(feed) {
  if (!normalizeURL(feed.url)) return [];

  const folders = [];
  for (const node of await chrome.bookmarks.search({ title: feed.name })) {
    if (node.url || node.title !== feed.name) continue;
    const children = await chrome.bookmarks.getChildren(node.id);
    if (children.some((child) => sameURL(child.url, feed.url))) folders.push(node);
  }
  return folders;
}

/**
 * Removes extra folders for a feed, such as ones another install created before sync caught up
 * @param {import("./config.js").FeedItem} feed
 * @returns {Promise<void>}
 */
async function mergeDuplicateFolders(feed) {
  const folders = (await findFeedFolders(feed)).sort(oldestFirst);
  if (folders.length < 2) return;

  const [kept, ...extras] = folders;
  console.log(`removing ${extras.length} duplicate folder(s) for "${feed.name}"`);
  for (const folder of extras) await chrome.bookmarks.removeTree(folder.id);
  await chrome.storage.local.set({ [feed.uuid + FOLDER_KEY_SUFFIX]: kept.id });
}

/**
 * Removes bookmarks with the same URL from a folder, keeping the oldest
 * @param {string} folderId
 * @returns {Promise<chrome.bookmarks.BookmarkTreeNode[]>} Remaining children
 */
async function removeDuplicateBookmarks(folderId) {
  const children = await chrome.bookmarks.getChildren(folderId);
  const seen = new Set();
  const remaining = [];
  for (const node of [...children].sort(oldestFirst)) {
    const url = node.url && normalizeURL(node.url);
    if (url && seen.has(url)) {
      await chrome.bookmarks.remove(node.id);
      continue;
    }
    if (url) seen.add(url);
    remaining.push(node);
  }
  return remaining.sort((a, b) => a.index - b.index);
}

/**
 * Builds the bookmarks a feed's folder should contain, in order
 * @param {import("./config.js").FeedItem} feed
 * @param {import("rss-parser").Output<{}>} rss
 * @returns {{ title: string, url: string }[]}
 */
function wantedBookmarks(feed, rss) {
  const wanted = [];
  const seen = new Set();
  const add = (title, link) => {
    const url = normalizeURL(link);
    if (!url || seen.has(url)) return;
    seen.add(url);
    wanted.push({ title, url });
  };

  for (const item of rss.items) add(he.decode(item.title || item.link || ""), item.link);
  add(`Open ${feed.name}`, feed.url);
  return wanted;
}

/**
 * Updates feed item bookmarks, changing only what differs so synced installs settle on the same result
 * @param {import("./config.js").FeedItem} feed
 * @returns {Promise<void>}
 */
async function updateFeedBookmarks(feed) {
  console.log("updating", feed);
  await mergeDuplicateFolders(feed);
  const folderId = await findOrCreateFolder(feed);

  const parser = new RSSParser();
  let rss;
  try {
    const response = await fetch(feed.rssURL, { cache: "no-cache" });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    rss = await parser.parseString(await response.text());
  } catch (e) {
    return console.error(`Failed to fetch "${feed.name}" (${feed.rssURL}):`, e);
  }

  const wanted = wantedBookmarks(feed, rss);
  const wantedURLs = new Set(wanted.map((bookmark) => bookmark.url));

  const existing = new Map();
  for (const node of await removeDuplicateBookmarks(folderId)) {
    const url = node.url && normalizeURL(node.url);
    if (!url) continue;
    if (wantedURLs.has(url)) existing.set(url, node);
    else await chrome.bookmarks.remove(node.id);
  }

  const order = (await chrome.bookmarks.getChildren(folderId)).map((node) => node.id);
  for (const [index, bookmark] of wanted.entries()) {
    const node = existing.get(bookmark.url);
    if (!node) {
      const created = await chrome.bookmarks.create({ parentId: folderId, index, ...bookmark });
      order.splice(index, 0, created.id);
      continue;
    }

    if (node.title !== bookmark.title) await chrome.bookmarks.update(node.id, { title: bookmark.title });
    const position = order.indexOf(node.id);
    if (position !== index) {
      await chrome.bookmarks.move(node.id, { parentId: folderId, index });
      order.splice(position, 1);
      order.splice(index, 0, node.id);
    }
  }
}

/**
 * Removes duplicate folders and bookmarks that arrived through bookmark sync
 * @returns {Promise<void>}
 */
async function cleanUpSyncedDuplicates() {
  const { feeds } = await loadConfig();
  for (const feed of feeds) {
    await mergeDuplicateFolders(feed);
    const folderId = (await chrome.storage.local.get())[feed.uuid + FOLDER_KEY_SUFFIX];
    if (folderId === undefined) continue;
    try {
      await removeDuplicateBookmarks(folderId);
    } catch (e) {
      console.error(`Failed to clean up "${feed.name}":`, e);
    }
  }
}

/**
 * Checks whether a new bookmark belongs to one of the feed folders
 * @param {chrome.bookmarks.BookmarkTreeNode} node
 * @returns {Promise<boolean>}
 */
async function isFeedBookmark(node) {
  const stored = await chrome.storage.local.get();
  const folderIds = Object.entries(stored)
    .filter(([key]) => key.endsWith(FOLDER_KEY_SUFFIX))
    .map(([, id]) => id);
  if (folderIds.includes(node.parentId)) return true;
  const { feeds } = await loadConfig();
  return !node.url && feeds.some((feed) => feed.name === node.title);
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
  if (areaName !== "sync" || !config) return;
  return enqueue(async () => {
    await deleteRemovedFeedFolders(config);
    if (config.newValue) await init();
  });
});

chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === "poll") return enqueue(init);
});

chrome.runtime.onStartup.addListener(() => enqueue(init));

const CLEANUP_DELAY_MS = 2000;
let importing = false;
let cleanupTimer;

function scheduleCleanup() {
  clearTimeout(cleanupTimer);
  cleanupTimer = setTimeout(() => enqueue(cleanUpSyncedDuplicates), CLEANUP_DELAY_MS);
}

chrome.bookmarks.onImportBegan.addListener(() => {
  importing = true;
});

chrome.bookmarks.onImportEnded.addListener(() => {
  importing = false;
  scheduleCleanup();
});

chrome.bookmarks.onCreated.addListener(async (id, node) => {
  if (!importing && (await isFeedBookmark(node))) scheduleCleanup();
});

(async () => {
  if (!(await chrome.alarms.get("poll"))) {
    await chrome.alarms.create("poll", { periodInMinutes: POLL_MINUTES });
  }
  await enqueue(init);
})();
