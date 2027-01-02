import { loadConfig, saveConfig } from "./config.js";

const FEED_TYPES = /(rss|atom|rdf|feed)\+xml|application\/(rss|atom|feed)/i;
const COMMON_FEED_PATHS = ["/feed", "/rss", "/feed.xml", "/rss.xml", "/atom.xml", "/index.xml", "/feed/"];

/**
 * Discovered feed
 * @typedef {Object} DiscoveredFeed
 * @property {string} name
 * @property {string} rssURL
 * @property {string} url
 */

function readPage() {
  const isFeed = /xml|rss|atom/i.test(document.contentType);
  const links = [...document.querySelectorAll("link[rel~='alternate'][href], link[rel~='feed'][href]")].map(
    (link) => ({ href: link.href, type: link.type || "", title: link.title || "" })
  );
  return { isFeed, links, title: document.title, url: location.href, origin: location.origin };
}

/**
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function looksLikeFeed(url) {
  try {
    const response = await fetch(url, { redirect: "follow" });
    if (!response.ok) return false;
    const head = (await response.text()).slice(0, 2048);
    return /<(rss|feed|rdf:RDF)[\s>]/i.test(head);
  } catch {
    return false;
  }
}

/**
 * @param {chrome.tabs.Tab} tab
 * @returns {Promise<DiscoveredFeed[]>}
 */
async function discoverFeeds(tab) {
  const [{ result: page }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPage });
  const siteName = page.title || new URL(page.url).hostname;

  if (page.isFeed) return [{ name: siteName, rssURL: page.url, url: page.origin }];

  const found = page.links
    .filter((link) => FEED_TYPES.test(link.type) || (!link.type && /rss|atom|feed/i.test(link.href)))
    .map((link) => ({ name: link.title || siteName, rssURL: link.href, url: page.origin }));
  if (found.length) return dedupe(found);

  const probes = await Promise.all(
    COMMON_FEED_PATHS.map(async (path) => {
      const rssURL = new URL(path, page.origin).href;
      return (await looksLikeFeed(rssURL)) ? { name: siteName, rssURL, url: page.origin } : null;
    })
  );
  return dedupe(probes.filter(Boolean)).slice(0, 1);
}

/**
 * @param {DiscoveredFeed[]} feeds
 * @returns {DiscoveredFeed[]}
 */
function dedupe(feeds) {
  const seen = new Set();
  return feeds.filter((feed) => !seen.has(feed.rssURL) && seen.add(feed.rssURL));
}

/**
 * @param {DiscoveredFeed} feed
 * @param {Set<string>} subscribed
 */
function renderFeed(feed, subscribed) {
  const item = document.createElement("li");
  const text = document.createElement("div");
  const name = document.createElement("strong");
  const url = document.createElement("small");
  const button = document.createElement("button");

  name.textContent = feed.name;
  url.textContent = feed.rssURL;
  url.title = feed.rssURL;
  text.append(name, url);

  const markAdded = () => {
    button.textContent = "Added";
    button.disabled = true;
  };
  button.textContent = "Add";
  if (subscribed.has(feed.rssURL)) markAdded();

  button.addEventListener("click", async () => {
    button.disabled = true;
    const config = await loadConfig();
    if (!config.feeds.some((f) => f.rssURL === feed.rssURL)) {
      config.feeds.push({ uuid: crypto.randomUUID(), ...feed });
      await saveConfig(config);
    }
    markAdded();
  });

  item.append(text, button);
  document.querySelector("#feeds").append(item);
}

document.addEventListener("DOMContentLoaded", async () => {
  const status = document.querySelector("#status");
  document.querySelector("#options").addEventListener("click", (event) => {
    event.preventDefault();
    chrome.runtime.openOptionsPage();
  });

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.startsWith("http")) {
    status.textContent = "Feeds can only be found on web pages.";
    return;
  }

  let feeds;
  try {
    feeds = await discoverFeeds(tab);
  } catch (e) {
    console.error(e);
    status.textContent = "Could not read this page.";
    return;
  }

  if (!feeds.length) {
    status.textContent = "No feeds found on this page. You can still add one from Manage feeds.";
    return;
  }

  status.remove();
  const subscribed = new Set((await loadConfig()).feeds.map((f) => f.rssURL));
  feeds.forEach((feed) => renderFeed(feed, subscribed));
});
