
import { createRequire } from "node:module";
import { promises as dns } from "node:dns";

const require = createRequire(import.meta.url);
const lookup = dns.lookup;
dns.lookup = (host, options) => /^(www\.)?recovery-[a-z0-9-]+\.test$/.test(host)
  ? Promise.resolve([{ address: "1.1.1.1", family: 4 }])
  : lookup(host, options);

function company(host) {
  const label = host.replace(/^www\./, "").replace(/\.test$/, "").replace(/^recovery-/, "");
  const [kind, number] = label.split("-");
  const id = String(Number(number));
  const type = { conference: "Conference", summit: "Summit", association: "Exhibition", mixed: "Expo" }[kind] || "Expo";
  const name = "Horizon " + type + " " + id;
  const owner = kind === "association" ? "Horizon Industry Association" : "Horizon Fairs Ltd";
  const quote = "Register to exhibit at the annual " + name + " this June";
  return { kind, name, owner, quote };
}

const undici = require("undici");
undici.fetch = async (input, init) => {
  const url = new URL(input);
  if (!/^(www\.)?recovery-[a-z0-9-]+\.test$/.test(url.hostname)) throw new Error("Unexpected website fixture origin");
  const { kind, name, owner, quote } = company(url.hostname);
  if (kind === "blocked") return new Response("Forbidden", { status: 403 });
  if (kind === "dead") return new Response("<title>Not found</title>", { status: 404, headers: { "content-type": "text/html" } });
  if (kind === "timeout") {
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  }
  let title = name;
  let evidence = '<h2>Organized by ' + owner + '</h2><p>' + quote + '. Book your exhibition stand. Our annual B2B event includes exhibitor registration, delegate registration and visitor registration. See the previous editions and this year?s floor plan.</p><footer>' + owner + '</footer>';
  if (kind === "mixed") evidence += "<p>We also offer event management services, stall fabrication and AV equipment rental to customers.</p>";
  if (kind === "ambiguous") evidence = "<p>Discover what is happening at the annual " + name + " this June. We host information on this event for trade visitors and list programme topics. The organisers and exhibitors have not been announced.</p>";
  if (kind === "exporter") { title = "Industrial pump supplier"; evidence = "<p>We manufacture and export industrial pumps and machinery. Our catalog lists industrial pump models and spare parts. Contact our product sales department for export documentation.</p>"; }
  if (kind === "vendor") { title = "Horizon Booth Fabricators"; evidence = "<p>Exhibition stall fabrication, booth design and build, and exhibition stands for clients. We do not organize independent trade fairs. We supply event equipment and build stands for external organizers.</p>"; }
  if (kind === "software") { title = "Horizon Event Registration Software"; evidence = "<p>We provide event registration software, ticketing software, badge printing solutions and event technology for third-party organisers. We only sell software services.</p>"; }
  const meta = kind === "exporter" ? '<meta name="description" content="Industrial pump manufacturer and exporter">' : "";
  return new Response("<html><head><title>" + title + "</title>" + meta + "</head><body><h1>" + title + "</h1>" +
    evidence + "</body></html>", { headers: { "content-type": "text/html" } });
};

const originalFetch = globalThis.fetch;
const incidents = new Map();
function classification(input) {
  const { kind, name, owner, quote } = company(new URL(input.originalUrl).hostname);
  const source = input.sources[0];
  const negatives = {
    exporter: "We manufacture and export industrial pumps and machinery",
    vendor: "Exhibition stall fabrication, booth design and build, and exhibition stands for clients",
    software: "We provide event registration software, ticketing software, badge printing solutions",
  };
  const isNegative = Boolean(negatives[kind]);
  const isAmbiguous = kind === "ambiguous";
  const owns = !isNegative && !isAmbiguous;
  const evidence = {
    sourceId: source.sourceId,
    evidenceQuote: isAmbiguous ? "Discover what is happening at the annual " + name + " this June" : negatives[kind] || quote,
  };
  return {
    companyId: input.companyId, companyName: source.pageTitle, organiserName: owns ? owner : null,
    decision: isNegative ? "NOT_ORGANISER" : isAmbiguous ? "NEEDS_REVIEW" : "CONFIRMED_ORGANISER",
    relevanceScore: isNegative ? 15 : isAmbiguous ? 65 : 80, confidence: "high", ownsEvents: isAmbiguous ? null : owns,
    businessType: isNegative ? "Other company" : kind === "association" ? "Association (also organizes)" : "Organizer",
    targetMarketFit: isNegative ? "irrelevant" : isAmbiguous ? "uncertain" : "relevant",
    alsoProvidesServices: kind === "mixed" || isNegative,
    decisionReason: "Deterministic recovery test fixture.",
    evidence: [evidence],
    ownedEvents: owns ? [{ ...evidence, name, date: null, venue: null, eventType: "Professional event", role: "organiser" }] : [],
  };
}

globalThis.fetch = async (input, init) => {
  if (!String(input).startsWith("https://generativelanguage.googleapis.com/")) return originalFetch(input, init);
  const { contents } = JSON.parse(init.body);
  const prompt = contents[0].parts[0].text;
  const body = /<untrusted_webpage_data>\n([\s\S]+)\n<\/untrusted_webpage_data>/.exec(prompt);
  const entries = body ? JSON.parse(body[1]) : [];
  const key = init.headers["x-goog-api-key"];
  const incident = /\brecovery-(outage|limited)-\d+\.test/.exec(prompt)?.[1] || "";
  const previous = incidents.get(incident) || 0;
  if (incident) incidents.set(incident, previous + 1);
  let status = 200;
  if (key === "fixture-action-required") status = 403;
  else if (incident === "outage" && previous === 0) status = 503;
  else if (incident === "limited" && previous === 0) status = 429;
  console.log(JSON.stringify({ event: "fixture_gemini", at: performance.now(), status, companies: entries.length || 1 }));
  if (status !== 200) return Response.json({ error: {} }, { status, headers: { "Retry-After": "1" } });
  const result = entries.length ? { results: entries.map(classification) } : { message: "OK" };
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }],
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25 } });
};

if (process.connected && process.argv[2] !== "migrate" && /server[\\/]main\.ts$/.test(process.argv[1] || "")) {
  process.on("message", (message) => {
    if (message === "fixture:SIGINT") process.emit("SIGINT", "SIGINT");
    if (message === "fixture:SIGTERM") process.emit("SIGTERM", "SIGTERM");
  });
}
