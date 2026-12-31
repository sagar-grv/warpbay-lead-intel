import * as cheerio from "cheerio";
import type { EvidencePage, ScrapeResult } from "./types";
import { getRootDomain } from "./url-utils";

// These patterns rank crawl targets and retained evidence. They never determine eligibility or scores.
export const eventEvidenceCue = /\b(events?|expos?|exhibitions?|exhibitors?|trade fairs?|trade shows?|summits?|conferences?|congress|conventions?|register|registration|sponsors?|sponsorship|editions?|book(?: your| a)? (?:stall|stand|space|booth)|portfolio|flagship)\b/i;
const identityCue = /\b(organi[sz](?:er|ed|es|ing)|owned by|operated by|produced by|presented by|co-organi[sz]er|our own|hosted by)\b/i;
const businessCue = /\b(services?|solutions?|products?|about(?: us)?|company|clients?|who we are|equipment|manufacturer|contact|for clients|management)\b/i;

function clean(value: string) {
  return value.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
}

function excerpt(value: string, limit: number) {
  if (value.length <= limit) return value;
  const end = value.lastIndexOf(" ", limit);
  return value.slice(0, end > limit / 2 ? end : limit);
}

function priority(value: string) {
  return Number(identityCue.test(value)) * 4 + Number(eventEvidenceCue.test(value)) * 3 + Number(businessCue.test(value)) * 2;
}

export function collectEvidencePage(html: string, url: string, sourceId: string): EvidencePage {
  const $ = cheerio.load(html);
  const title = clean($("title").first().text() || $("h1").first().text());
  const description = clean($('meta[name="description"], meta[property="og:description"]').first().attr("content") || "");
  const structured = new Set<string>();
  const inspectStructured = (value: unknown, depth = 0) => {
    if (!value || typeof value !== "object" || depth > 5 || structured.size >= 8) return;
    if (Array.isArray(value)) {
      for (const entry of value.slice(0, 25)) inspectStructured(entry, depth + 1);
      return;
    }
    const obj = value as Record<string, unknown>;
    const type = [obj["@type"]].flat().filter((entry): entry is string => typeof entry === "string").join(" ");
    const dates = (field: unknown) => typeof field === "string" ? field.match(/^\d{4}-\d{2}-\d{2}/)?.[0] || "" : "";
    const name = (field: unknown) => field && typeof field === "object" && "name" in field && typeof field.name === "string" ? field.name : "";
    if (typeof obj.name === "string" && /event|organi[sz]ation|corporation/i.test(type)) {
      const meta = [type, obj.name, dates(obj.startDate), dates(obj.endDate), name(obj.location), name(obj.organizer)];
      structured.add(excerpt(clean(meta.filter(Boolean).join(" | ")), 400));
    }
    for (const key of ["@graph", "mainEntity", "event", "subEvent"]) inspectStructured(obj[key], depth + 1);
  };
  $('script[type="application/ld+json"]').slice(0, 12).each((_, element) => {
    const raw = $(element).text();
    if (!raw || raw.length > 90_000) return;
    try { inspectStructured(JSON.parse(raw)); } catch { /* Invalid JSON-LD can be ignored. */ }
  });
  $("script,style,svg,iframe,template,noscript,[hidden],[aria-hidden=true],[id*='cookie-banner'],[class*='cookie-banner'],[id*='onetrust'],[class*='job-listing'],[id*='job-listing']").remove();
  const blocks: Array<{ text: string; rank: number; index: number }> = [];
  const seen = new Set<string>();
  $("main h1, main h2, main h3, body h1, body h2, body h3, body p, body li, body article, body section, body button, body div, body footer, body [role=button]").each((_, element) => {
    const node = $(element);
    if (node.closest("nav,[role=navigation]").length) return;
    if (node.find("h1,h2,h3,p,li,article,section,button,div").length) return;
    const value = clean(node.text() || node.attr("aria-label") || "");
    if (value.length < 3 || seen.has(value)) return;
    seen.add(value);
    const chunks = value.match(/[^.!?。！？]+(?:[.!?。！？]+|$)/g) || [value];
    if (value.length <= 360) {
      blocks.push({ text: value, rank: priority(value), index: blocks.length });
    } else {
      let group = "";
      for (const part of chunks) {
        if (group && group.length + part.length > 360) {
          blocks.push({ text: group, rank: priority(group), index: blocks.length });
          group = "";
        }
        for (const segment of part.trim().match(/.{1,360}(?:\s|$)|.{1,360}/gu) || []) {
          group = clean(group + " " + segment);
          if (group.length >= 270) {
            blocks.push({ text: excerpt(group, 360), rank: priority(group), index: blocks.length });
            group = "";
          }
        }
      }
      if (group) blocks.push({ text: group, rank: priority(group), index: blocks.length });
    }
  });
  const headings = [...new Set($("h1,h2,h3").map((_, el) => clean($(el).text())).get().filter(Boolean))]
    .map((value) => excerpt(value, 150)).slice(0, 14);
  if (!blocks.length) {
    const value = clean($("body").clone().find("nav,[role=navigation]").remove().end().text());
    if (value) {
      blocks.push({ text: excerpt(value, 360), rank: priority(value), index: 0 });
      if (value.length > 360) {
        const tail = clean(value.slice(Math.max(360, value.length - 360)));
        if (tail) blocks.push({ text: tail, rank: priority(tail), index: 1 });
      }
    }
  }
  const keep = new Set([...blocks.slice(0, 4), ...blocks.slice(-2)]);
  for (const block of blocks.slice().sort((a, b) => b.rank - a.rank || a.index - b.index).slice(0, 18)) keep.add(block);
  const ranked = [...keep].sort((a, b) => b.rank - a.rank || a.index - b.index);
  const snippets = [...new Set([...(ranked[0] ? [ranked[0].text] : []), ...structured,
    ...blocks.slice(0, 2).map((item) => item.text), ...ranked.map((item) => item.text)])];
  const links: EvidencePage["links"] = [];
  const linkKeys = new Set<string>();
  $("a[href],button[data-url],button[data-href],[role=button][data-url]").each((_, element) => {
    const node = $(element);
    const label = clean(node.text() || node.attr("aria-label") || node.find("img[alt]").first().attr("alt") || "");
    const href = node.attr("href") || node.attr("data-url") || node.attr("data-href") || "";
    if (!href || href.startsWith("#")) return;
    try {
      const target = new URL(href, url);
      if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) return;
      target.hash = "";
      const external = getRootDomain(target.hostname) !== getRootDomain(url);
      if (/^(?:www\.)?(?:facebook|instagram|linkedin|x|twitter|youtube|tiktok)\.com$/i.test(target.hostname)) return;
      const contexts = node.parents("article,li,section,div,p").slice(0, 5).map((_, parent) => clean($(parent).text())).get();
      const context = contexts.find((text) => text.length <= 1400 && (identityCue.test(text) || eventEvidenceCue.test(text)))
        || contexts.find((text) => text.length > label.length && text.length <= 600) || "";
      const labelIndex = label ? context.indexOf(label) : -1;
      const nearby = excerpt(context.slice(Math.max(0, labelIndex - 150)), 250);
      const linkedEvent = external && /expo|summit|event|show|fair|conf|exhibit|register/i.test(target.hostname + target.pathname);
      if (!eventEvidenceCue.test(label + " " + target.pathname) && !linkedEvent && !(external && eventEvidenceCue.test(nearby))) return;
      if (linkKeys.has(target.href) || target.href.length > 400 || target.href === url) return;
      linkKeys.add(target.href);
      if (links.length < 24) links.push({ text: excerpt(label, 120), url: target.href, context: nearby, external });
    } catch { /* Invalid href is not evidence. */ }
  });
  return { sourceId, sourceUrl: url, pageTitle: excerpt(title, 180), description: excerpt(description, 360), headings, snippets, links };
}

const placeholderText = /^(?:loading(?:\s*\d+)?|please wait|home|untitled|welcome|enable javascript(?: to (?:continue|run this app))?|javascript (?:is )?required|you need to enable javascript to run this app|this site requires javascript)[.!… ]*$/i;

export function hasUsableBusinessEvidence(scrape: ScrapeResult) {
  if (scrape.siteState !== "ok" && scrape.siteState !== "timeout") return false;
  const usable = (raw: string) => {
    const value = clean(raw);
    return /\p{L}/u.test(value) && !placeholderText.test(value);
  };
  if (scrape.evidencePages?.length) {
    return scrape.evidencePages.some((page) => [page.description, ...page.headings, ...page.snippets, ...page.links.map((link) => link.text)].some(usable))
      || Boolean(scrape.jsonLdOrgName || scrape.upcomingEvents.length);
  }
  // Existing checkpoints predate source pages. Do not treat their metadata or flat text as lost.
  return [scrape.metaDescription, scrape.bodyText, scrape.footerText, ...scrape.headingsText.split(" | "), scrape.explicitOrganizerText || ""].some(usable)
    || Boolean(scrape.jsonLdOrgName || scrape.upcomingEvents.length);
}

export function checkpointPages(scrape: ScrapeResult): EvidencePage[] {
  if (scrape.evidencePages?.length) return scrape.evidencePages;
  return [{
    sourceId: "checkpoint",
    sourceUrl: scrape.finalUrl || scrape.inputUrl,
    pageTitle: scrape.title,
    description: scrape.metaDescription,
    headings: scrape.headingsText.split(" | ").filter(Boolean),
    snippets: [scrape.explicitOrganizerText || "", scrape.footerText, scrape.bodyText].flatMap((value) =>
      value.match(/.{1,360}(?:\s|$)|.{1,360}/gsu) || []).filter(Boolean),
    links: [],
  }];
}

